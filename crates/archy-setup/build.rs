//! Embeds the freshly built archy.exe and archy-ui.exe into the installer.
//! Build them first: `cargo build --release -p archy -p archy-ui`, then this crate.

use std::path::PathBuf;

fn main() {
    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap());
    // OUT_DIR sits a few folders under target/<profile>/ (the depth differs between cargo layouts), so look upwards for the folder holding the built exes.
    let profile_dir = out
        .ancestors()
        .find(|p| p.join("archy.exe").exists())
        .expect("target dir: build archy and archy-ui first")
        .to_path_buf();
    for name in ["archy.exe", "archy-ui.exe"] {
        let src = profile_dir.join(name);
        println!("cargo:rerun-if-changed={}", src.display());
        if !src.exists() {
            panic!(
                "{} not found: build archy and archy-ui first",
                src.display()
            );
        }
        std::fs::copy(&src, out.join(name)).expect("copy payload");
    }
    println!("cargo:rerun-if-changed=../../assets/archy.ico");
    let mut res = winresource::WindowsResource::new();
    res.set_icon("../../assets/archy.ico");
    let version = std::env::var("CARGO_PKG_VERSION").unwrap();
    res.set("FileDescription", "Archy Setup");
    res.set("ProductName", "Archy");
    res.set("CompanyName", "Archy");
    res.set("FileVersion", &version);
    res.set("ProductVersion", &version);
    res.set("OriginalFilename", "Archy-Setup.exe");
    res.set("InternalName", "Archy-Setup");
    res.set("LegalCopyright", "Copyright (c) 2026 Archy contributors. GPL-3.0-only.");
    println!("cargo:rerun-if-changed=setup.manifest");
    res.set_manifest_file("setup.manifest");
    if let Err(e) = res.compile() {
        println!("cargo:warning=icon not embedded: {e}");
    }
}
