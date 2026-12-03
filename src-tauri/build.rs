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
}
