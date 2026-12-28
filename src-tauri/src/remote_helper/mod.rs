pub(crate) mod assets;
pub(crate) mod client;
pub(crate) mod deploy;

pub(crate) use client::RemoteHelperManager;
pub(crate) use deploy::{
    deploy_remote_helper, helper_connection_key, probe_remote_helper_status,
    uninstall_remote_helper,
};
