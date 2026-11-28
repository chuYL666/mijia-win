//! Read-only body measurements for the signed-in account.
//!
//! Bluetooth scales never publish a measurement as an MIoT property: the phone
//! app uploads each weighing to the account's health records, so that service is
//! the only place a desktop client can read the numbers the phone already shows.
use crate::{
    auth::HealthCredentials,
    crypto,
    error::{AppError, Result},
};
use reqwest::Client;
use serde::Serialize;
use serde_json::Value;
use std::time::Duration;

const USER_AGENT: &str =
    "Android-7.1.1-1.0.0-ONEPLUS A3010-136-22a7a2 APP/xiaomi.smarthome APPV/11.9.623";
const HOST: &str = "hlth.io.mi.com";
const WINDOW: &str = "/app/v1/data/get_fitness_data_by_time";
const PAGE_LIMIT: usize = 4;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BodyRecord {
    /// Measurement time in seconds since the epoch.
    pub time: u64,
    pub weight: f64,
    pub bmi: Option<f64>,
    pub body_fat: Option<f64>,
    pub muscle: Option<f64>,
    pub water: Option<f64>,
    pub score: Option<i64>,
    pub visceral_fat: Option<f64>,
}

fn positive(value: &Value, key: &str) -> Option<f64> {
    value[key].as_f64().filter(|v| v.is_finite() && *v > 0.0)
}

fn record(item: &Value) -> Option<BodyRecord> {
    let value: Value = match item["value"].as_str() {
        Some(text) => serde_json::from_str(text).ok()?,
        None => item["value"].clone(),
    };
    let weight = positive(&value, "weight")?;
    Some(BodyRecord {
        time: item["time"].as_u64().unwrap_or_default(),
        weight,
        bmi: positive(&value, "bmi"),
        body_fat: positive(&value, "body_fat_rate"),
        muscle: positive(&value, "muscle_mass"),
        water: positive(&value, "moisture_rate"),
        score: value["body_score"].as_i64().filter(|v| *v > 0),
        visceral_fat: positive(&value, "visceral_fat"),
    })
}

fn parse(body: &Value) -> Result<Vec<BodyRecord>> {
    if body["code"].as_i64().unwrap_or(0) != 0 {
        return Err(AppError::new(
            "healthUnavailable",
            "暂时无法读取体脂秤记录，请稍后重试。",
            true,
        ));
    }
    let mut records: Vec<BodyRecord> = body["result"]["data_list"]
        .as_array()
        .map(|items| items.iter().filter_map(record).collect())
        .unwrap_or_default();
    records.sort_by(|a, b| b.time.cmp(&a.time));
    records.dedup_by(|a, b| a.time == b.time);
    records.truncate(60);
    Ok(records)
}

async fn window(
    client: &Client,
    session: &HealthCredentials,
    start: u64,
    end: u64,
    next: Option<&str>,
) -> Result<(Value, Option<String>)> {
    if !session.valid() {
        return Err(AppError::auth());
    }
    let mut payload = serde_json::json!({
        "startTime": start,
        "endTime": end,
        "key": "weight",
        "reverse": true,
    });
    if let Some(next) = next {
        payload["next_key"] = Value::String(next.to_owned());
    }
    let data = payload.to_string();
    let nonce = crypto::random_nonce();
    let (fields, key) = crypto::health_query(WINDOW, &data, &session.security, &nonce)?;
    let cookie = format!(
        "serviceToken={}; cUserId={}; userId={}; locale=zh_CN",
        session.service_token, session.c_user_id, session.user_id
    );
    let response = client
        .get(format!("https://{HOST}{WINDOW}"))
        .query(&fields)
        .header(reqwest::header::COOKIE, cookie)
        .header("region_tag", "cn")
        .header(reqwest::header::ACCEPT, "application/json, text/plain, */*")
        .send()
        .await
        .map_err(AppError::network)?;
    if response.status().as_u16() == 401 {
        return Err(AppError::new(
            "healthAuth",
            "体脂秤记录需要重新验证小米账号。",
            false,
        ));
    }
    if !response.status().is_success() {
        return Err(AppError::new(
            "healthUnavailable",
            "暂时无法读取体脂秤记录，请稍后重试。",
            true,
        ));
    }
    let text = response.text().await.map_err(AppError::network)?;
    let plain = if text.trim_start().starts_with('{') {
        text
    } else {
        String::from_utf8(crypto::decrypt_response(&key, &text)?).map_err(|_| AppError::protocol())?
    };
    let body: Value = serde_json::from_str(&plain).map_err(|_| AppError::protocol())?;
    let next = body["result"]["has_more"]
        .as_bool()
        .unwrap_or(false)
        .then(|| body["result"]["next_key"].as_str().map(str::to_owned))
        .flatten();
    Ok((body, next))
}

/// The newest measurements first. `days` is clamped so a stale setting can
/// never ask the service for an unreasonable window.
pub async fn body_records(session: &HealthCredentials, days: u32) -> Result<Vec<BodyRecord>> {
    let client = Client::builder()
        .user_agent(USER_AGENT)
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(AppError::network)?;
    let end = crate::models::epoch_secs();
    let start = end.saturating_sub(u64::from(days.clamp(1, 365)) * 86_400);
    let (mut body, mut next) = window(&client, session, start, end, None).await?;
    let mut records = parse(&body)?;
    for _ in 1..PAGE_LIMIT {
        let Some(cursor) = next.clone() else { break };
        let (page, more) = window(&client, session, start, end, Some(&cursor)).await?;
        records.extend(parse(&page)?);
        next = more;
        body = page;
        if records.len() >= 60 || !body["result"]["has_more"].as_bool().unwrap_or(false) {
            break;
        }
    }
    records.sort_by(|a, b| b.time.cmp(&a.time));
    records.dedup_by(|a, b| a.time == b.time);
    records.truncate(60);
    Ok(records)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn body_composition_payload_keeps_the_metrics_the_phone_shows() {
        let body = serde_json::json!({
            "code":0,
            "result":{"data_list":[{
                "time":1795786297,
                "value":"{\"weight\":59.0,\"bmi\":20.2,\"body_fat_rate\":13.6,\"muscle_mass\":48.4,\"moisture_rate\":58.6,\"body_score\":80,\"visceral_fat\":6.0}"
            }]}
        });
        let records = parse(&body).unwrap();
        assert_eq!(records.len(), 1);
        let record = &records[0];
        assert_eq!(record.time, 1_795_786_297);
        assert_eq!(record.weight, 59.0);
        assert_eq!(record.bmi, Some(20.2));
        assert_eq!(record.body_fat, Some(13.6));
        assert_eq!(record.muscle, Some(48.4));
        assert_eq!(record.score, Some(80));
    }

    #[test]
    fn zero_weight_and_duplicate_times_are_dropped() {
        let body = serde_json::json!({
            "result":{"data_list":[
                {"time":2,"value":"{\"weight\":0}"},
                {"time":3,"value":"{\"weight\":61.2}"},
                {"time":3,"value":"{\"weight\":61.2}"},
                {"time":1,"value":"{\"weight\":60.0}"}
            ]}
        });
        let records = parse(&body).unwrap();
        assert_eq!(records.iter().map(|r| r.time).collect::<Vec<_>>(), [3, 1]);
    }
}
