use crate::model_dir_migration::ModelDirMigrationSession;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::process::Child;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

pub type SharedChild = Arc<Mutex<Child>>;
pub type SharedMigrationSession = Arc<ModelDirMigrationSession>;

#[derive(Clone, Debug, Default)]
pub struct ProxySettings {
    pub mode: String,
    pub url: String,
    pub bypass: String,
}

pub struct AppState {
    pub tasks: Mutex<HashMap<String, SharedChild>>,
    /// In-process tasks (no worker child), cancelled by flipping the flag.
    pub native_tasks: Mutex<HashMap<String, Arc<AtomicBool>>>,
    pub cancelled_tasks: Mutex<HashSet<String>>,
    pub terminal_tasks: Mutex<HashSet<String>>,
    /// Cancellation request file each cooperating worker polls between chunks.
    /// Creating that file asks the worker to stop on its own instead of being killed.
    pub cancel_requests: Mutex<HashMap<String, PathBuf>>,
    /// Tasks served by the resident inference process, whose cancellation is acknowledged by a
    /// finished request instead of an exited process (the process outlives the task).
    pub resident_tasks: Mutex<HashSet<String>>,
    pub migrations: Arc<Mutex<HashMap<String, SharedMigrationSession>>>,
    pub proxy_settings: Mutex<ProxySettings>,
}

impl AppState {
    pub fn new() -> Self {
        Self {
            tasks: Mutex::new(HashMap::new()),
            native_tasks: Mutex::new(HashMap::new()),
            cancelled_tasks: Mutex::new(HashSet::new()),
            terminal_tasks: Mutex::new(HashSet::new()),
            cancel_requests: Mutex::new(HashMap::new()),
            resident_tasks: Mutex::new(HashSet::new()),
            migrations: Arc::new(Mutex::new(HashMap::new())),
            proxy_settings: Mutex::new(ProxySettings {
                mode: "system".into(),
                ..ProxySettings::default()
            }),
        }
    }
}
