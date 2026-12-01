fn main() {
    #[cfg(feature = "desktop")]
    {
        // Use one shared compatibility resource for the app and native tests.
        // Layered child input windows require Windows 8+ compatibility.
        let skip_tauri = std::env::var_os("MIJIA_SKIP_TAURI_BUILD").is_some();
        let skip_embed = std::env::var_os("MIJIA_SKIP_EMBED").is_some();
        eprintln!("[mijia-build] start skip_tauri={skip_tauri} skip_embed={skip_embed}");
        if skip_tauri {
            // Offline fallback: the cfg the desktop module needs, without the
            // Windows resource step that can block on some toolchains.
            println!("cargo:rustc-cfg=desktop");
        } else {
            let windows = tauri_build::WindowsAttributes::new_without_app_manifest();
            tauri_build::try_build(tauri_build::Attributes::new().windows_attributes(windows))
                .expect("build desktop resources");
            eprintln!("[mijia-build] tauri_build done");
        }
        println!("cargo:rerun-if-changed=windows-app-manifest.xml");
        println!("cargo:rerun-if-changed=windows-compatibility.rc");
        if !skip_embed && std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
            eprintln!("[mijia-build] embed start");
            embed_resource::compile_for_everything(
                "windows-compatibility.rc",
                embed_resource::NONE,
            )
            .manifest_required()
            .expect("embed Windows compatibility manifest");
            eprintln!("[mijia-build] embed done");
        }
        eprintln!("[mijia-build] end");
    }
}
