//! What happened, newest last: shown in the window and kept in a file, so
//! that an update's restart does not lose it. It never holds a credential or
//! an enrollment token.

use lurq::core::Signal;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

/// How many lines the window shows.
const SHOWN: usize = 200;

#[derive(Clone)]
pub struct Log {
    file: Arc<PathBuf>,
    pub lines: Signal<Arc<Vec<String>>>,
}

impl Log {
    /// The log of `data_dir`, with the end of what earlier launches wrote.
    pub fn open(data_dir: &Path) -> Self {
        let file = data_dir.join("demo.log");
        let earlier = std::fs::read_to_string(&file).unwrap_or_default();
        Self {
            lines: Signal::new(Arc::new(last(earlier.lines().map(str::to_owned).collect()))),
            file: Arc::new(file),
        }
    }

    pub fn add(&self, text: &str) {
        let line = format!("{}  {text}", time_of_day(SystemTime::now()));
        // The window has the line even when the disk does not take it.
        let _ =
            std::fs::create_dir_all(self.file.parent().unwrap_or(Path::new("."))).and_then(|()| {
                std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&*self.file)
                    .and_then(|mut file| writeln!(file, "{line}"))
            });
        self.lines.update(|lines| {
            let mut next = lines.to_vec();
            next.push(line);
            *lines = Arc::new(last(next));
        });
    }
}

fn last(mut lines: Vec<String>) -> Vec<String> {
    lines.drain(..lines.len().saturating_sub(SHOWN));
    lines
}

/// `14:05:09`, in UTC as Shipmap's own times are.
fn time_of_day(now: SystemTime) -> String {
    let seconds = now
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs() % 86_400);
    format!(
        "{:02}:{:02}:{:02}",
        seconds / 3600,
        seconds / 60 % 60,
        seconds % 60
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn writes_the_time_of_day() {
        let at = UNIX_EPOCH + Duration::from_secs(86_400 * 3 + 14 * 3600 + 5 * 60 + 9);
        assert_eq!(time_of_day(at), "14:05:09");
    }

    #[test]
    fn keeps_the_newest_lines() {
        let lines = last((0..SHOWN + 5).map(|n| n.to_string()).collect());
        assert_eq!(lines.len(), SHOWN);
        assert_eq!(lines[0], "5");
    }
}
