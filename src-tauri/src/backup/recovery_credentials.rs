use std::collections::BTreeMap;
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::LocalFree;
use windows_sys::Win32::Security::Cryptography::{
    CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
};

type Credentials = BTreeMap<String, String>;

pub(super) fn seal(values: &Credentials) -> Result<Vec<u8>, String> {
    let encoded = serde_json::to_vec(values).map_err(|error| error.to_string())?;
    protect(encoded, true)
}

pub(super) fn open(data: Vec<u8>) -> Result<Credentials, String> {
    let decoded = protect(data, false)?;
    serde_json::from_slice(&decoded).map_err(|_| "The recovery credentials are damaged.".into())
}

fn protect(mut data: Vec<u8>, encrypt: bool) -> Result<Vec<u8>, String> {
    let input = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(data.len())
            .map_err(|_| "The recovery credential record is too large.")?,
        pbData: data.as_mut_ptr(),
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: null_mut(),
    };
    let ok = unsafe {
        if encrypt {
            CryptProtectData(
                &input,
                null(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                null_mut(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        }
    };
    if ok == 0 {
        return Err(format!(
            "Could not access the protected recovery credentials: {}",
            std::io::Error::last_os_error()
        ));
    }
    let result = unsafe {
        let bytes = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        LocalFree(output.pbData.cast());
        bytes
    };
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn protects_recovery_credentials_for_current_user() {
        for values in [
            Credentials::new(),
            Credentials::from([("soulseek_password".into(), "original password".into())]),
        ] {
            let sealed = seal(&values).unwrap();
            assert!(!sealed
                .windows(b"original password".len())
                .any(|part| part == b"original password"));
            assert_eq!(open(sealed).unwrap(), values);
        }
    }
}
