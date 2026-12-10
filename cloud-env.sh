#!/usr/bin/env bash
# Cloud-host build environment for the mijia monitor project.
# /usr 为临时层，JDK 放在持久化的 /home/user 下，避免会话结束后丢失。
export JAVA_HOME=/home/user/jdk17/current
export ANDROID_HOME=/home/user/android-sdk
export ANDROID_NDK_HOME=/home/user/android-sdk/ndk/27.2.12479018
export CARGO_HOME=/home/user/.cargo
export RUSTUP_HOME=/home/user/.rustup
export MIJIA_KEYSTORE=/home/user/work/mijia/keystore/mijia.jks
export PATH="$CARGO_HOME/bin:/home/user/gradle/gradle-9.6.1/bin:$ANDROID_HOME/platform-tools:$JAVA_HOME/bin:$PATH"
