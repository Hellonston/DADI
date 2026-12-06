//! Durable generation jobs (M08.2). Provider-neutral: `engine` drives persisted
//! jobs through a [`provider::Provider`]; `magnific-generation` adds the real one.
//!
//! - `types`: `JobRecord` (SPEC §12 `generation` compatible) and the state model.
//! - `jobs`: atomic, project-scoped persistence and the credit allowance.
//! - `engine`: write-ahead submit, polling, reconciliation, resumable outputs.
//! - `fake` (test builds and debug profiles only): the fault-injecting provider.

pub mod engine;
#[cfg(any(test, debug_assertions))]
pub mod fake;
pub mod jobs;
pub mod link;
pub mod magnific;
pub mod provider;
pub mod types;

#[cfg(test)]
mod fault_runner;
#[cfg(test)]
mod magnific_tests;
#[cfg(test)]
mod tests;

use std::collections::HashSet;
use std::sync::{Arc, Mutex};

use engine::{Engine, EngineConfig, Providers};

pub const GENERATION_CHANGED_EVENT: &str = "creative://generation-changed";

/// Shared command state: the provider list, one engine per project, and the set
/// of jobs that currently have a worker thread.
#[derive(Default)]
pub struct GenerationRegistry {
    pub providers: Arc<Providers>,
    engines: Mutex<std::collections::HashMap<String, Arc<Engine>>>,
    running: Arc<Mutex<HashSet<String>>>,
}

impl GenerationRegistry {
    pub fn engine(
        &self,
        key: &str,
        build: impl FnOnce(Arc<Providers>) -> crate::creative::store::Result<Engine>,
    ) -> crate::creative::store::Result<(Arc<Engine>, bool)> {
        let mut engines = self.engines.lock().unwrap();
        if let Some(e) = engines.get(key) {
            return Ok((e.clone(), false));
        }
        let engine = Arc::new(build(self.providers.clone())?);
        engines.insert(key.to_string(), engine.clone());
        Ok((engine, true))
    }

    /// Runs the job on a worker thread unless one already is.
    pub fn spawn(&self, key: &str, engine: Arc<Engine>, job_id: String) {
        let token = format!("{key}/{job_id}");
        if !self.running.lock().unwrap().insert(token.clone()) {
            return;
        }
        let running = self.running.clone();
        std::thread::spawn(move || {
            let _ = engine.run_job(&job_id);
            running.lock().unwrap().remove(&token);
        });
    }
}

pub fn default_config() -> EngineConfig {
    EngineConfig::default()
}
