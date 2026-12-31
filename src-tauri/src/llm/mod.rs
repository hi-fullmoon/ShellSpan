//! Shared LLM protocol boundary.
pub(crate) mod adapter;
mod adapters;
pub(crate) mod config;
pub(crate) mod connection_test;
pub(crate) mod discovery;
pub(crate) mod errors;
pub(crate) mod inline_command;
pub(crate) mod registry;
pub(crate) mod replay;
#[cfg(test)]
mod tests;
pub(crate) mod transport;
pub(crate) mod types;
pub(crate) mod usage;

pub(crate) mod catalog;
pub(crate) mod routes;
pub(crate) mod runtime;

#[cfg(test)]
mod catalog_tests;
