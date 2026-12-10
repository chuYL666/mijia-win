fn main() {
    #[cfg(feature = "desktop")]
    {
        // One resource file for the whole app: compatibility manifest, version
        // info and the executable icon. A second `embed_resource` archive used
        // to shadow tauri-build's one, which silently dropped the taskbar icon
        // and the version info, so everything is compiled in a single place.
        let windows = tauri_build::WindowsAttributes::new()
            .app_manifest(include_str!("windows-app-manifest.xml"))
            .window_icon_path("icons/mijia.ico");
        tauri_build::try_build(tauri_build::Attributes::new().windows_attributes(windows))
            .expect("build desktop resources");
        println!("cargo:rerun-if-changed=windows-app-manifest.xml");
        println!("cargo:rerun-if-changed=icons/mijia.ico");
        // Probe switches must never be baked into cached build script output.
        println!("cargo:rerun-if-env-changed=MIJIA_SKIP_EMBED");
        println!("cargo:rerun-if-env-changed=MIJIA_SKIP_TAURI_BUILD");
    }
    #[cfg(not(feature = "desktop"))]
    {
        // 安卓工程的 Kotlin 包名 / applicationId 是 io.mijiadesktop.monitor，
        // 而根配置里的 identifier 仍是桌面端的 .client。JNI 符号由 identifier
        // 推导（Java_io_mijiadesktop_monitor_Rust_*），两者不一致会导致
        // UnsatisfiedLinkError，一进 Activity 就闪退，这里在移动端构建时纠正。
        std::env::set_var(
            "TAURI_CONFIG",
            r#"{"identifier":"io.mijiadesktop.monitor","build":{"frontendDist":"../dist-mobile","devUrl":null,"beforeDevCommand":null,"beforeBuildCommand":null}}"#,
        );
        // 移动端只需要 tauri-build 生成权限与配置代码，不加载 Windows 资源。
        tauri_build::build();
    }
}
