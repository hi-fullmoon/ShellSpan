pub(crate) mod args;
pub(crate) mod binary;
pub(crate) mod control_master;
pub(crate) mod exec;
pub(crate) mod port_forward;
pub(crate) mod preflight;
pub(crate) mod sftp;

pub(crate) use control_master::ControlMasterManager;

use crate::models::SystemOpenSshStatus;

pub(crate) fn system_openssh_status() -> SystemOpenSshStatus {
    match binary::discover_system_ssh() {
        Some(found) => SystemOpenSshStatus {
            available: true,
            binary_path: Some(found.path.to_string_lossy().into_owned()),
            version: found.version,
            supports_control_master: binary::supports_control_master(),
        },
        None => SystemOpenSshStatus {
            available: false,
            binary_path: None,
            version: None,
            supports_control_master: binary::supports_control_master(),
        },
    }
}
