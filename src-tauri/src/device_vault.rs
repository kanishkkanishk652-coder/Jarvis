//! Native Windows DPAPI (`CurrentUser` scope) device credential vault.
//!
//! Security invariants:
//! - Encrypted with `CryptProtectData` + `CRYPTPROTECT_UI_FORBIDDEN` (NO `CRYPTPROTECT_LOCAL_MACHINE`).
//! - Bound with per-device optional entropy (`jarvis-device-vault-v1|<device_id>`) so ciphertext
//!   blobs cannot be swapped between device IDs.
//! - File names are strictly `SHA-256(device_id)` hex under `%LOCALAPPDATA%\JarvisCommandCenter\device_vault`
//!   (no raw user-controlled path segments, preventing traversal).
//! - Decrypted buffers returned by DPAPI and temporary Rust `Vec<u8>` wrappers are zeroized via
//!   `write_volatile` before `LocalFree` / drop.
//! - Never exposes raw credentials to JavaScript or logs; `Debug` always redacts secrets.
//! - On non-Windows hosts this fails closed with an explicit error (no plaintext fallback).

use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::ipc_protocol::zeroize_bytes;

#[cfg(windows)]
use std::path::PathBuf;

/// Maximum valid device ID length (matches Stage 7 control plane contract).
const MAX_DEVICE_ID_LEN: usize = 96;

/// Validated wrapper around plaintext device credential bytes that zeroizes on drop.
pub struct ZeroizingCredential(Vec<u8>);

impl ZeroizingCredential {
    pub fn from_vec(mut raw: Vec<u8>) -> Result<Self, String> {
        // Trim surrounding whitespace without leaving untracked copies.
        while raw.last().is_some_and(|b| b.is_ascii_whitespace()) {
            let last = raw.len() - 1;
            unsafe {
                std::ptr::write_volatile(&mut raw[last], 0);
            }
            raw.pop();
        }
        let invalid_reason: Option<&'static str> = match std::str::from_utf8(&raw) {
            Err(_) => Some("Stored device credential is not valid UTF-8."),
            Ok(s) if s.is_empty() || s.len() > 256 || !s.starts_with("dc_") => {
                Some("Stored device credential format is invalid.")
            }
            Ok(s) if s.bytes().any(|b| b.is_ascii_control() || b.is_ascii_whitespace()) => {
                Some("Stored device credential contains illegal characters.")
            }
            Ok(_) => None,
        };
        if let Some(reason) = invalid_reason {
            zeroize_bytes(&mut raw);
            return Err(reason.to_string());
        }
        Ok(Self(raw))
    }

    pub fn from_bridge_token_vec(mut raw: Vec<u8>) -> Result<Self, String> {
        while raw.last().is_some_and(|b| b.is_ascii_whitespace()) {
            let last = raw.len() - 1;
            unsafe {
                std::ptr::write_volatile(&mut raw[last], 0);
            }
            raw.pop();
        }
        let invalid_reason: Option<&'static str> = match std::str::from_utf8(&raw) {
            Err(_) => Some("Stored bridge pairing token is not valid UTF-8."),
            Ok(s) if s.len() < 16 || s.len() > 256 => {
                Some("Stored bridge pairing token length must be between 16 and 256 characters.")
            }
            Ok(s)
                if !s.bytes().all(|b| {
                    b.is_ascii_alphanumeric()
                        || b == b'-'
                        || b == b'_'
                        || b == b'.'
                        || b == b'='
                        || b == b'+'
                        || b == b'/'
                }) =>
            {
                Some("Stored bridge pairing token contains illegal characters.")
            }
            Ok(_) => None,
        };
        if let Some(reason) = invalid_reason {
            zeroize_bytes(&mut raw);
            return Err(reason.to_string());
        }
        Ok(Self(raw))
    }

    pub fn as_str(&self) -> &str {
        // Validated in `from_vec` or `from_bridge_token_vec`
        std::str::from_utf8(&self.0).unwrap_or("")
    }
}

impl std::fmt::Debug for ZeroizingCredential {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ZeroizingCredential([REDACTED])")
    }
}

impl Drop for ZeroizingCredential {
    fn drop(&mut self) {
        zeroize_bytes(&mut self.0);
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultStatusResponse {
    pub available: bool,
    pub backend: String,
    pub has_credential: bool,
    pub device_id: String,
    pub error: Option<String>,
}

/// Validates device IDs strictly to prevent path confusion or malformed entropy.
pub fn validate_device_id(device_id: &str) -> Result<String, String> {
    let trimmed = device_id.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_DEVICE_ID_LEN {
        return Err("Device ID must be between 1 and 96 characters.".to_string());
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.')
    {
        return Err("Device ID contains unsupported characters.".to_string());
    }
    if trimmed.contains("..") {
        return Err("Device ID cannot contain '..'.".to_string());
    }
    Ok(trimmed.to_string())
}

/// Derives a safe, fixed-length hex filename from a validated device ID.
pub fn device_vault_filename(device_id: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"jarvis-vault-file-v1|");
    hasher.update(device_id.as_bytes());
    format!("{}.dpapi", hex::encode(hasher.finalize()))
}

/// Derives deterministic per-device DPAPI optional entropy so blobs cannot be swapped.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn device_vault_entropy(device_id: &str) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(b"jarvis-device-vault-v1|");
    hasher.update(device_id.as_bytes());
    hasher.finalize().into()
}

/// Validates bridge pairing tokens strictly before native DPAPI storage or broker use.
pub fn validate_pairing_token(token: &str) -> Result<String, String> {
    let trimmed = token.trim();
    if trimmed.len() < 16 || trimmed.len() > 256 {
        return Err("Bridge pairing token length must be between 16 and 256 characters.".to_string());
    }
    if !trimmed.bytes().all(|b| {
        b.is_ascii_alphanumeric()
            || b == b'-'
            || b == b'_'
            || b == b'.'
            || b == b'='
            || b == b'+'
            || b == b'/'
    }) {
        return Err("Bridge pairing token contains illegal characters.".to_string());
    }
    Ok(trimmed.to_string())
}

/// Derives a deterministic DPAPI filename for the local Desktop Hands bridge pairing token.
pub fn bridge_vault_filename() -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"jarvis-bridge-vault-file-v1");
    format!("{}.dpapi", hex::encode(hasher.finalize()))
}

/// Derives deterministic DPAPI entropy for the local Desktop Hands bridge pairing token.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn bridge_vault_entropy() -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(b"jarvis-bridge-pairing-vault-v1");
    hasher.finalize().into()
}

/// Scrubs any `dc_<token>` substring from text before returning errors/data to JS or logs.
pub fn scrub_device_credentials(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(pos) = rest.find("dc_") {
        out.push_str(&rest[..pos]);
        let after = &rest[pos + 3..];
        let token_len = after
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || *b == b'-' || *b == b'_')
            .count();
        if token_len >= 12 {
            out.push_str("[REDACTED_CREDENTIAL]");
            rest = &after[token_len..];
        } else {
            out.push_str("dc_");
            rest = after;
        }
    }
    out.push_str(rest);
    out
}

#[cfg(windows)]
fn resolve_vault_dir() -> Result<PathBuf, String> {
    let local_app_data = std::env::var_os("LOCALAPPDATA")
        .ok_or_else(|| "LOCALAPPDATA environment variable unavailable.".to_string())?;
    let base = PathBuf::from(local_app_data);
    if !base.is_absolute() {
        return Err("LOCALAPPDATA path is not absolute.".to_string());
    }
    let dir = base.join("JarvisCommandCenter").join("device_vault");
    std::fs::create_dir_all(&dir)
        .map_err(|_| "Failed to initialize native secure vault directory.".to_string())?;
    Ok(dir)
}

#[cfg(windows)]
fn resolve_vault_path(device_id: &str) -> Result<PathBuf, String> {
    let safe_id = validate_device_id(device_id)?;
    let dir = resolve_vault_dir()?;
    let target = dir.join(device_vault_filename(&safe_id));
    if target.parent() != Some(dir.as_path()) {
        return Err("Vault path confinement check failed.".to_string());
    }
    Ok(target)
}

#[cfg(windows)]
fn resolve_bridge_vault_path() -> Result<PathBuf, String> {
    let dir = resolve_vault_dir()?;
    let target = dir.join(bridge_vault_filename());
    if target.parent() != Some(dir.as_path()) {
        return Err("Bridge vault path confinement check failed.".to_string());
    }
    Ok(target)
}

#[cfg(windows)]
fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Encrypts `plaintext` using Windows DPAPI (`CurrentUser` scope, UI forbidden).
#[cfg(windows)]
fn dpapi_protect_current_user(plaintext: &[u8], entropy: &[u8]) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let mut data_in = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(plaintext.len()).map_err(|_| "Credential too large.".to_string())?,
        pbData: plaintext.as_ptr() as *mut u8,
    };
    let mut entropy_blob = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(entropy.len()).map_err(|_| "Entropy too large.".to_string())?,
        pbData: entropy.as_ptr() as *mut u8,
    };
    let mut data_out = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    let desc = to_wide_null("JARVIS Device Credential");

    // Deliberately omit CRYPTPROTECT_LOCAL_MACHINE so only the current Windows user can decrypt.
    let ok = unsafe {
        CryptProtectData(
            &mut data_in,
            desc.as_ptr(),
            &mut entropy_blob,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut data_out,
        )
    };
    if ok == 0 || data_out.pbData.is_null() || data_out.cbData == 0 {
        return Err("Windows DPAPI CryptProtectData failed.".to_string());
    }
    let encrypted =
        unsafe { std::slice::from_raw_parts(data_out.pbData, data_out.cbData as usize) }.to_vec();
    unsafe {
        LocalFree(data_out.pbData as _);
    }
    Ok(encrypted)
}

/// Decrypts a Windows DPAPI (`CurrentUser` scope) ciphertext and zeroizes the OS buffer before freeing.
#[cfg(windows)]
fn dpapi_unprotect_current_user(ciphertext: &[u8], entropy: &[u8]) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    if ciphertext.is_empty() || ciphertext.len() > 65_536 {
        return Err("Stored DPAPI credential blob size is invalid.".to_string());
    }

    let mut data_in = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(ciphertext.len()).map_err(|_| "Blob too large.".to_string())?,
        pbData: ciphertext.as_ptr() as *mut u8,
    };
    let mut entropy_blob = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(entropy.len()).map_err(|_| "Entropy too large.".to_string())?,
        pbData: entropy.as_ptr() as *mut u8,
    };
    let mut data_out = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };

    let ok = unsafe {
        CryptUnprotectData(
            &mut data_in,
            std::ptr::null_mut(),
            &mut entropy_blob,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut data_out,
        )
    };
    if ok == 0 || data_out.pbData.is_null() || data_out.cbData == 0 {
        return Err("Windows DPAPI CryptUnprotectData failed.".to_string());
    }
    let plain_len = data_out.cbData as usize;
    let plain_slice = unsafe { std::slice::from_raw_parts_mut(data_out.pbData, plain_len) };
    let plain_vec = plain_slice.to_vec();
    // Overwrite OS-allocated plaintext buffer before LocalFree.
    zeroize_bytes(plain_slice);
    unsafe {
        LocalFree(data_out.pbData as _);
    }
    Ok(plain_vec)
}

#[cfg(windows)]
pub fn store_device_credential(device_id: &str, raw_credential: &str) -> Result<(), String> {
    use std::io::Write;
    let safe_id = validate_device_id(device_id)?;
    let mut cred_bytes = raw_credential.as_bytes().to_vec();
    let validated = ZeroizingCredential::from_vec(std::mem::take(&mut cred_bytes))?;
    let entropy = device_vault_entropy(&safe_id);
    let encrypted = dpapi_protect_current_user(validated.as_str().as_bytes(), &entropy)?;
    drop(validated);

    let target = resolve_vault_path(&safe_id)?;
    let tmp = target.with_extension("dpapi.tmp");
    let write_res = (|| -> Result<(), String> {
        let mut f = std::fs::File::create(&tmp)
            .map_err(|_| "Failed to create temporary DPAPI vault file.".to_string())?;
        f.write_all(&encrypted)
            .map_err(|_| "Failed to write DPAPI vault file.".to_string())?;
        f.sync_all()
            .map_err(|_| "Failed to flush DPAPI vault file.".to_string())?;
        drop(f);
        // Atomic replace on Windows (remove old first if rename fails due to existing target)
        if let Err(_) = std::fs::rename(&tmp, &target) {
            let _ = std::fs::remove_file(&target);
            std::fs::rename(&tmp, &target)
                .map_err(|_| "Failed to finalize DPAPI vault file.".to_string())?;
        }
        Ok(())
    })();
    if write_res.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    write_res
}

#[cfg(not(windows))]
pub fn store_device_credential(_device_id: &str, _raw_credential: &str) -> Result<(), String> {
    Err("Native Windows DPAPI secure storage is only available on Windows 10/11.".to_string())
}

#[cfg(windows)]
pub fn load_device_credential(device_id: &str) -> Result<ZeroizingCredential, String> {
    let safe_id = validate_device_id(device_id)?;
    let target = resolve_vault_path(&safe_id)?;
    if !target.exists() {
        return Err("No native device credential stored for this device.".to_string());
    }
    let encrypted = std::fs::read(&target)
        .map_err(|_| "Failed to read native DPAPI vault file.".to_string())?;
    let entropy = device_vault_entropy(&safe_id);
    let plain = dpapi_unprotect_current_user(&encrypted, &entropy)?;
    ZeroizingCredential::from_vec(plain)
}

#[cfg(not(windows))]
pub fn load_device_credential(_device_id: &str) -> Result<ZeroizingCredential, String> {
    Err("Native Windows DPAPI secure storage is only available on Windows 10/11.".to_string())
}

#[cfg(windows)]
pub fn delete_device_credential(device_id: &str) -> Result<bool, String> {
    let safe_id = validate_device_id(device_id)?;
    let target = resolve_vault_path(&safe_id)?;
    if !target.exists() {
        return Ok(false);
    }
    // Best-effort overwrite before unlink
    if let Ok(meta) = std::fs::metadata(&target) {
        let len = (meta.len() as usize).min(65_536);
        if len > 0 {
            let zeros = vec![0u8; len];
            let _ = std::fs::write(&target, &zeros);
        }
    }
    std::fs::remove_file(&target)
        .map_err(|_| "Failed to delete native DPAPI vault file.".to_string())?;
    Ok(true)
}

#[cfg(not(windows))]
pub fn delete_device_credential(_device_id: &str) -> Result<bool, String> {
    Err("Native Windows DPAPI secure storage is only available on Windows 10/11.".to_string())
}

pub fn get_vault_status(device_id: &str) -> VaultStatusResponse {
    let safe_id = match validate_device_id(device_id) {
        Ok(id) => id,
        Err(err) => {
            return VaultStatusResponse {
                available: false,
                backend: "unavailable".to_string(),
                has_credential: false,
                device_id: String::new(),
                error: Some(err),
            };
        }
    };

    #[cfg(windows)]
    {
        match resolve_vault_path(&safe_id) {
            Ok(path) => VaultStatusResponse {
                available: true,
                backend: "windows_dpapi_current_user".to_string(),
                has_credential: path.is_file(),
                device_id: safe_id,
                error: None,
            },
            Err(err) => VaultStatusResponse {
                available: false,
                backend: "windows_dpapi_current_user".to_string(),
                has_credential: false,
                device_id: safe_id,
                error: Some(err),
            },
        }
    }

    #[cfg(not(windows))]
    {
        VaultStatusResponse {
            available: false,
            backend: "unavailable_non_windows".to_string(),
            has_credential: false,
            device_id: safe_id,
            error: Some(
                "Native Windows DPAPI secure storage is only available on Windows 10/11."
                    .to_string(),
            ),
        }
    }
}

#[cfg(windows)]
pub fn store_bridge_pairing_token(raw_token: &str) -> Result<(), String> {
    use std::io::Write;
    let safe_token = validate_pairing_token(raw_token)?;
    let mut token_bytes = safe_token.as_bytes().to_vec();
    let validated = ZeroizingCredential::from_bridge_token_vec(std::mem::take(&mut token_bytes))?;
    let entropy = bridge_vault_entropy();
    let encrypted = dpapi_protect_current_user(validated.as_str().as_bytes(), &entropy)?;
    drop(validated);

    let target = resolve_bridge_vault_path()?;
    let tmp = target.with_extension("dpapi.tmp");
    let write_res = (|| -> Result<(), String> {
        let mut f = std::fs::File::create(&tmp)
            .map_err(|_| "Failed to create temporary DPAPI bridge vault file.".to_string())?;
        f.write_all(&encrypted)
            .map_err(|_| "Failed to write DPAPI bridge vault file.".to_string())?;
        f.sync_all()
            .map_err(|_| "Failed to flush DPAPI bridge vault file.".to_string())?;
        drop(f);
        if let Err(_) = std::fs::rename(&tmp, &target) {
            let _ = std::fs::remove_file(&target);
            std::fs::rename(&tmp, &target)
                .map_err(|_| "Failed to finalize DPAPI bridge vault file.".to_string())?;
        }
        Ok(())
    })();
    if write_res.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    write_res
}

#[cfg(not(windows))]
pub fn store_bridge_pairing_token(_raw_token: &str) -> Result<(), String> {
    Err("Native Windows DPAPI secure storage is only available on Windows 10/11.".to_string())
}

#[cfg(windows)]
pub fn load_bridge_pairing_token() -> Result<ZeroizingCredential, String> {
    let target = resolve_bridge_vault_path()?;
    if !target.exists() {
        return Err("No native bridge pairing token stored.".to_string());
    }
    let encrypted = std::fs::read(&target)
        .map_err(|_| "Failed to read native DPAPI bridge vault file.".to_string())?;
    let entropy = bridge_vault_entropy();
    let plain = dpapi_unprotect_current_user(&encrypted, &entropy)?;
    ZeroizingCredential::from_bridge_token_vec(plain)
}

#[cfg(not(windows))]
pub fn load_bridge_pairing_token() -> Result<ZeroizingCredential, String> {
    Err("Native Windows DPAPI secure storage is only available on Windows 10/11.".to_string())
}

#[cfg(windows)]
pub fn delete_bridge_pairing_token() -> Result<bool, String> {
    let target = resolve_bridge_vault_path()?;
    if !target.exists() {
        return Ok(false);
    }
    if let Ok(meta) = std::fs::metadata(&target) {
        let len = (meta.len() as usize).min(65_536);
        if len > 0 {
            let zeros = vec![0u8; len];
            let _ = std::fs::write(&target, &zeros);
        }
    }
    std::fs::remove_file(&target)
        .map_err(|_| "Failed to delete native DPAPI bridge vault file.".to_string())?;
    Ok(true)
}

#[cfg(not(windows))]
pub fn delete_bridge_pairing_token() -> Result<bool, String> {
    Err("Native Windows DPAPI secure storage is only available on Windows 10/11.".to_string())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeVaultStatusResponse {
    pub available: bool,
    pub backend: String,
    pub has_token: bool,
    pub error: Option<String>,
}

pub fn get_bridge_vault_status() -> BridgeVaultStatusResponse {
    #[cfg(windows)]
    {
        match resolve_bridge_vault_path() {
            Ok(path) => BridgeVaultStatusResponse {
                available: true,
                backend: "windows_dpapi_current_user".to_string(),
                has_token: path.is_file(),
                error: None,
            },
            Err(err) => BridgeVaultStatusResponse {
                available: false,
                backend: "windows_dpapi_current_user".to_string(),
                has_token: false,
                error: Some(err),
            },
        }
    }

    #[cfg(not(windows))]
    {
        BridgeVaultStatusResponse {
            available: false,
            backend: "unavailable_non_windows".to_string(),
            has_token: false,
            error: Some(
                "Native Windows DPAPI secure storage is only available on Windows 10/11."
                    .to_string(),
            ),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_device_ids_and_prevents_traversal() {
        assert_eq!(validate_device_id("win-desktop-1").unwrap(), "win-desktop-1");
        assert!(validate_device_id("../etc/passwd").is_err());
        assert!(validate_device_id("bad/id").is_err());
        assert!(validate_device_id("bad\\id").is_err());
        assert!(validate_device_id("").is_err());
        assert!(validate_device_id(&"a".repeat(97)).is_err());
    }

    #[test]
    fn hashes_filenames_and_scrubs_credentials() {
        let f1 = device_vault_filename("win-pc-1");
        let f2 = device_vault_filename("win-pc-2");
        assert!(f1.ends_with(".dpapi"));
        assert_eq!(f1.len(), 70); // 64 hex + ".dpapi"
        assert_ne!(f1, f2);
        assert!(!f1.contains("win-pc-1"));

        let scrubbed = scrub_device_credentials("leak dc_abcdefghijklmnopqrstuvwxyz123456 end");
        assert!(!scrubbed.contains("dc_abcdefghijklmnopqrstuvwxyz"));
        assert!(scrubbed.contains("[REDACTED_CREDENTIAL]"));
    }

    #[test]
    fn zeroizing_credential_validates_and_redacts_debug() {
        assert!(ZeroizingCredential::from_vec(b"not_a_dc_token".to_vec()).is_err());
        let cred = ZeroizingCredential::from_vec(b"dc_0123456789abcdef0123456789abcdef\n".to_vec())
            .expect("valid dc_ credential");
        assert_eq!(format!("{:?}", cred), "ZeroizingCredential([REDACTED])");
        assert!(cred.as_str().starts_with("dc_"));
        assert!(!cred.as_str().ends_with('\n'));
    }

    #[cfg(not(windows))]
    #[test]
    fn fails_closed_on_non_windows_hosts() {
        assert!(store_device_credential("win-pc-1", "dc_0123456789abcdef01234567").is_err());
        assert!(load_device_credential("win-pc-1").is_err());
        assert!(delete_device_credential("win-pc-1").is_err());
        let status = get_vault_status("win-pc-1");
        assert!(!status.available);
        assert!(!status.has_credential);
    }

    #[cfg(windows)]
    #[test]
    fn dpapi_roundtrip_rotation_and_delete_on_windows() {
        let dev_id = "stage72-dpapi-unit-test";
        let _ = delete_device_credential(dev_id);

        let c1 = "dc_stage72_unit_test_first_token_1234567890";
        let c2 = "dc_stage72_unit_test_rotated_token_0987654321";

        store_device_credential(dev_id, c1).expect("DPAPI store c1");
        assert!(get_vault_status(dev_id).has_credential);

        let loaded1 = load_device_credential(dev_id).expect("DPAPI load c1");
        assert_eq!(loaded1.as_str(), c1);
        drop(loaded1);

        // Rotate overwrites with new encrypted blob
        store_device_credential(dev_id, c2).expect("DPAPI store c2");
        let loaded2 = load_device_credential(dev_id).expect("DPAPI load c2");
        assert_eq!(loaded2.as_str(), c2);
        drop(loaded2);

        // On-disk file must not contain plaintext credential
        let raw_disk = std::fs::read(resolve_vault_path(dev_id).unwrap()).unwrap();
        let disk_str = String::from_utf8_lossy(&raw_disk);
        assert!(!disk_str.contains(c2));

        // Cross-device entropy mismatch must fail decryption
        let wrong_entropy = device_vault_entropy("other-device-id");
        assert!(dpapi_unprotect_current_user(&raw_disk, &wrong_entropy).is_err());

        // Delete removes credential cleanly
        assert!(delete_device_credential(dev_id).expect("DPAPI delete"));
        assert!(!get_vault_status(dev_id).has_credential);
        assert!(load_device_credential(dev_id).is_err());
    }

    #[test]
    fn validates_pairing_tokens() {
        assert!(validate_pairing_token("jarvis_bridge_valid_token_123456").is_ok());
        assert!(validate_pairing_token("short").is_err());
        assert!(validate_pairing_token("token with spaces 123456").is_err());
        assert!(validate_pairing_token("token_with.valid+chars=123456").is_ok());
    }

    #[test]
    fn bridge_vault_filename_is_deterministic_sha256() {
        let f1 = bridge_vault_filename();
        let f2 = bridge_vault_filename();
        assert_eq!(f1, f2);
        assert!(f1.ends_with(".dpapi"));
        assert_eq!(f1.len(), 70);
    }

    #[cfg(not(windows))]
    #[test]
    fn bridge_vault_fails_closed_on_non_windows() {
        assert!(store_bridge_pairing_token("token12345678901234").is_err());
        assert!(load_bridge_pairing_token().is_err());
        assert!(delete_bridge_pairing_token().is_err());
        let st = get_bridge_vault_status();
        assert!(!st.available);
        assert!(!st.has_token);
    }
}

