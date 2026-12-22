//! Every large institution holding a stock, from the SEC's quarterly Form 13F
//! data sets. The file is about 100 MB, so it is downloaded once per quarter.

use crate::{db, feeds, host::reqwest};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};

const PAGE: &str = "https://www.sec.gov/data-research/sec-markets-data/form-13f-data-sets";

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct Holder {
    pub manager: String,
    pub shares: f64,
    pub value: f64,
}
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct Ownership {
    /// The issuer as filed, so a wrong match is easy to see.
    pub issuer: String,
    pub cusip: String,
    pub period: String,
    pub holders: usize,
    pub shares: f64,
    pub value: f64,
    pub top: Vec<Holder>,
    /// Money in options on the stock, which is not ownership.
    pub calls: f64,
    pub puts: f64,
}

/// Words that say nothing about which company it is.
const NOISE: [&str; 24] = ["INC", "INCORPORATED", "CORP", "CORPORATION", "CO", "COMPANY", "COMPANIES", "COS", "LTD", "LIMITED", "PLC", "LLC", "LP", "THE", "NEW", "DEL", "COM", "SA", "NV", "AG", "HLDGS", "HOLDINGS", "HLDG", "HOLDING"];

fn words(name: &str) -> Vec<String> {
    let name = name.split(" /").next().unwrap_or(name).replace(".COM", " ").replace(['.', '\''], "");
    name.to_uppercase().split(|c: char| !c.is_ascii_alphanumeric()).filter(|w| !w.is_empty() && !NOISE.contains(w)).map(String::from).collect()
}

/// How well two names match: 2 for the same words or cut-off ones ("MACHS"
/// for "MACHINES"), 1 when a word only looks like an abbreviation ("MTRS" for
/// "MOTORS"), 0 for different companies.
fn likeness(a: &[String], b: &[String]) -> u8 {
    if a.is_empty() || a.len() != b.len() {
        return 0;
    }
    a.iter().zip(b).map(|(x, y)| {
        let (short, long) = if x.len() <= y.len() { (x.as_str(), y.as_str()) } else { (y.as_str(), x.as_str()) };
        let stem = short.strip_suffix('S').unwrap_or(short);
        if short == long || (stem.len() >= 3 && long.starts_with(stem)) {
            return 2;
        }
        let mut letters = long.chars();
        let abbreviation = short.len() >= 3 && short.as_bytes()[0] == long.as_bytes()[0] && short.chars().all(|c| letters.any(|l| l == c));
        u8::from(abbreviation)
    }).min().unwrap_or(0)
}

/// Rows of a tab-separated file, by column name.
fn rows(r: impl Read, want: &[&str], mut each: impl FnMut(&[&str])) -> Result<(), String> {
    let mut r = BufReader::with_capacity(1 << 20, r);
    let mut line = vec![];
    r.read_until(b'\n', &mut line).map_err(|e| e.to_string())?;
    let head = String::from_utf8_lossy(&line).to_uppercase();
    let head: Vec<&str> = head.trim_end().trim_start_matches('\u{feff}').split('\t').collect();
    let at: Vec<usize> = want.iter().map(|w| head.iter().position(|h| h == w).ok_or(format!("column {w} is missing"))).collect::<Result<_, _>>()?;
    loop {
        line.clear();
        if r.read_until(b'\n', &mut line).map_err(|e| e.to_string())? == 0 {
            return Ok(());
        }
        let text = String::from_utf8_lossy(&line);
        let cells: Vec<&str> = text.trim_end_matches(['\r', '\n']).split('\t').collect();
        let row: Vec<&str> = at.iter().map(|i| cells.get(*i).copied().unwrap_or("").trim()).collect();
        each(&row);
    }
}

pub fn scan(company: &str, submissions: impl Read, covers: impl Read, table: impl Read) -> Result<Ownership, String> {
    // Original filings for the newest quarter. Amendments would count twice.
    let mut filed: HashMap<String, String> = HashMap::new();
    rows(submissions, &["ACCESSION_NUMBER", "SUBMISSIONTYPE", "PERIODOFREPORT"], |r| {
        if r[1] == "13F-HR" {
            filed.insert(r[0].into(), r[2].into());
        }
    })?;
    let mut counts: HashMap<&str, usize> = HashMap::new();
    for p in filed.values() {
        *counts.entry(p).or_default() += 1;
    }
    let period = counts.into_iter().max_by_key(|x| x.1).map(|x| x.0.to_string()).ok_or("the file lists no filings")?;
    filed.retain(|_, p| *p == period);
    let mut managers: HashMap<String, String> = HashMap::new();
    rows(covers, &["ACCESSION_NUMBER", "FILINGMANAGER_NAME"], |r| {
        if filed.contains_key(r[0]) {
            managers.insert(r[0].into(), r[1].into());
        }
    })?;
    let target = words(company);
    let first = target.first().cloned().ok_or("no company name")?;
    #[derive(Default)]
    struct Found {
        name: String,
        likeness: u8,
        value: f64,
        calls: f64,
        puts: f64,
        by: HashMap<String, (f64, f64)>,
    }
    let mut found: HashMap<String, Found> = HashMap::new();
    rows(table, &["ACCESSION_NUMBER", "NAMEOFISSUER", "CUSIP", "VALUE", "SSHPRNAMT", "SSHPRNAMTTYPE", "PUTCALL"], |r| {
        // Cheap test first: millions of rows are other companies.
        if r[1].len() < 2 || !r[1].as_bytes()[0].eq_ignore_ascii_case(&first.as_bytes()[0]) && !r[1].to_uppercase().starts_with("THE ") {
            return;
        }
        let close = likeness(&target, &words(r[1]));
        if close == 0 || !filed.contains_key(r[0]) {
            return;
        }
        let (value, shares) = (r[3].parse::<f64>().unwrap_or(0.0), r[4].parse::<f64>().unwrap_or(0.0));
        let f = found.entry(r[2].to_uppercase()).or_default();
        if f.name.is_empty() {
            f.name = r[1].into();
        }
        f.likeness = f.likeness.max(close);
        match r[6].to_uppercase().as_str() {
            "CALL" => f.calls += value,
            "PUT" => f.puts += value,
            _ if r[5].eq_ignore_ascii_case("SH") => {
                f.value += value;
                let x = f.by.entry(r[0].into()).or_default();
                x.0 += shares;
                x.1 += value;
            }
            _ => {} // bonds
        }
    })?;
    let (cusip, f) = found.into_iter().max_by(|a, b| a.1.likeness.cmp(&b.1.likeness).then(a.1.value.total_cmp(&b.1.value))).ok_or_else(|| format!("no 13F holdings found for {company}"))?;
    let mut top: Vec<Holder> = f.by.iter().map(|(a, (s, v))| Holder { manager: managers.get(a).cloned().unwrap_or_else(|| a.clone()), shares: *s, value: *v }).collect();
    top.sort_by(|a, b| b.value.total_cmp(&a.value));
    let (holders, shares) = (top.len(), top.iter().map(|h| h.shares).sum());
    top.truncate(20);
    Ok(Ownership { issuer: f.name, cusip, period, holders, shares, value: f.value, top, calls: f.calls, puts: f.puts })
}

async fn fetch(url: &str, contact: &str) -> Result<reqwest::Response, String> {
    // The SEC asks every program to say who it is.
    let who = format!("NOSHTOCK {}", if contact.trim().is_empty() { "github.com/Ignosha/NOSHTOCK" } else { contact.trim() });
    let r = reqwest::Client::builder().user_agent(who).connect_timeout(std::time::Duration::from_secs(15)).timeout(std::time::Duration::from_secs(900)).build().map_err(|e| e.to_string())?.get(url).send().await.map_err(|e| e.to_string())?;
    if !r.status().is_success() {
        return Err(format!("SEC HTTP {}. Add your email under Settings, SEC contact.", r.status().as_u16()));
    }
    Ok(r)
}

/// The newest data set on the SEC's page, which lists them newest first.
pub fn newest(html: &str) -> Option<String> {
    let end = html.find("_form13f.zip")? + "_form13f.zip".len();
    let start = html[..end].rfind(['"', '\''])? + 1;
    let link = &html[start..end];
    let full = if link.starts_with('/') { format!("https://www.sec.gov{link}") } else { link.to_string() };
    full.starts_with("https://www.sec.gov/").then_some(full)
}

async fn dataset(dir: &Path, contact: &str) -> Result<PathBuf, String> {
    let url = newest(&fetch(PAGE, contact).await?.text().await.map_err(|e| e.to_string())?).ok_or("the SEC page lists no data set")?;
    let name = url.rsplit('/').next().unwrap_or("13f.zip").to_string();
    let path = dir.join(&name);
    if path.exists() {
        return Ok(path);
    }
    let bytes = fetch(&url, contact).await?.bytes().await.map_err(|e| e.to_string())?;
    let part = dir.join(format!("{name}.part"));
    std::fs::write(&part, &bytes).map_err(|e| e.to_string())?;
    // Only the newest quarter is kept.
    for old in std::fs::read_dir(dir).into_iter().flatten().flatten().filter(|f| f.file_name().to_string_lossy().ends_with("_form13f.zip")) {
        let _ = std::fs::remove_file(old.path());
    }
    std::fs::rename(&part, &path).map_err(|e| e.to_string())?;
    Ok(path)
}

fn read_zip(path: &Path, company: &str) -> Result<Ownership, String> {
    let open = |name: &str| -> Result<Vec<u8>, String> {
        let mut z = zip::ZipArchive::new(std::fs::File::open(path).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        let full = z.file_names().find(|n| n.ends_with(name)).map(String::from).ok_or(format!("{name} is missing"))?;
        let mut out = vec![];
        z.by_name(&full).map_err(|e| e.to_string())?.read_to_end(&mut out).map_err(|e| e.to_string())?;
        Ok(out)
    };
    let (subs, covers) = (open("SUBMISSION.tsv")?, open("COVERPAGE.tsv")?);
    // The holdings table is very large, so it is read as a stream.
    let mut z = zip::ZipArchive::new(std::fs::File::open(path).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    let full = z.file_names().find(|n| n.ends_with("INFOTABLE.tsv")).map(String::from).ok_or("INFOTABLE.tsv is missing")?;
    let table = z.by_name(&full).map_err(|e| e.to_string())?;
    scan(company, &subs[..], &covers[..], table)
}

pub async fn lookup(db_path: &Path, company: &str, contact: &str) -> Result<Ownership, String> {
    let dir = db_path.parent().ok_or("no folder")?.to_path_buf();
    let path = dataset(&dir, contact).await?;
    let key = format!("13f|{}|{}", path.file_name().unwrap_or_default().to_string_lossy(), words(company).join(" "));
    if let Some(hit) = db::cached(&db::open(db_path)?, &key, feeds::now() - 6 * 86_400) {
        return serde_json::from_str(&hit).map_err(|e| e.to_string());
    }
    let name = company.to_string();
    let found = tokio::task::spawn_blocking(move || read_zip(&path, &name)).await.map_err(|e| e.to_string())??;
    db::cache(&db::open(db_path)?, &key, &serde_json::to_string(&found).map_err(|e| e.to_string())?, feeds::now())?;
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_shortened_names_but_not_neighbours() {
        let score = |a: &str, b: &str| likeness(&words(a), &words(b));
        let m = |a: &str, b: &str| score(a, b) == 2;
        assert_eq!((score("GENERAL MOTORS CO", "GENERAL MTRS CO"), score("MICRON TECHNOLOGY", "MICROSOFT TECHNOLOGY")), (1, 0));
        assert!(m("INTERNATIONAL BUSINESS MACHINES CORP", "INTERNATIONAL BUSINESS MACHS"));
        assert!(m("Apple Inc.", "APPLE INC") && m("NVIDIA CORP", "NVIDIA CORPORATION") && m("AMAZON COM INC", "AMAZON COM INC"));
        assert!(!m("Apple Inc.", "APPLE HOSPITALITY REIT INC") && !m("Ford Motor Co", "FORD CREDIT"));
        assert!(!m("", "APPLE INC"));
    }

    #[test]
    fn adds_up_one_quarter_without_double_counting() {
        let subs = "ACCESSION_NUMBER\tFILING_DATE\tSUBMISSIONTYPE\tCIK\tPERIODOFREPORT\n1\tx\t13F-HR\t9\t30-SEP-2026\n2\tx\t13F-HR\t9\t30-SEP-2026\n3\tx\t13F-HR/A\t9\t30-SEP-2026\n4\tx\t13F-HR\t9\t30-JUN-2026\n";
        let covers = "ACCESSION_NUMBER\tFILINGMANAGER_NAME\n1\tBig Fund\n2\tSmall Fund\n3\tBig Fund\n";
        let table = "ACCESSION_NUMBER\tNAMEOFISSUER\tCUSIP\tVALUE\tSSHPRNAMT\tSSHPRNAMTTYPE\tPUTCALL\n1\tAPPLE INC\t037833100\t900\t9\tSH\t\n1\tAPPLE INC\t037833100\t100\t1\tSH\t\n1\tAPPLE INC\t037833100\t50\t1\tSH\tCall\n2\tAPPLE INC\t037833100\t200\t2\tSH\t\n3\tAPPLE INC\t037833100\t900\t9\tSH\t\n4\tAPPLE INC\t037833100\t900\t9\tSH\t\n2\tAPPLE HOSPITALITY REIT\t03784Y200\t5\t1\tSH\t\n";
        let o = scan("Apple Inc.", subs.as_bytes(), covers.as_bytes(), table.as_bytes()).unwrap();
        assert_eq!((o.holders, o.shares, o.value, o.calls), (2, 12.0, 1200.0, 50.0));
        assert_eq!((o.top[0].manager.as_str(), o.top[0].value, o.period.as_str()), ("Big Fund", 1000.0, "30-SEP-2026"));
        assert!(scan("Tesla", subs.as_bytes(), covers.as_bytes(), table.as_bytes()).is_err());
    }

    #[test]
    fn finds_the_newest_file() {
        let html = r#"<a href="/files/structureddata/data/form-13f-data-sets/01sep2026-30nov2026_form13f.zip">x</a><a href="/files/old_form13f.zip">"#;
        assert_eq!(newest(html).unwrap(), "https://www.sec.gov/files/structureddata/data/form-13f-data-sets/01sep2026-30nov2026_form13f.zip");
        assert!(newest("<a href=\"https://evil.example/a_form13f.zip\">").is_none());
    }

    #[tokio::test]
    #[ignore]
    async fn live_ownership() {
        let dir = std::env::temp_dir().join("noshtock-13f");
        std::fs::create_dir_all(&dir).unwrap();
        for c in ["NVIDIA CORP", "Apple Inc."] {
            let t = std::time::Instant::now();
            let o = lookup(&dir.join("t.db"), c, "").await.unwrap();
            println!("     {c}: {} {} {} holders, {:.0} shares, ${:.0}, top {:?}, took {:?}", o.issuer, o.period, o.holders, o.shares, o.value, o.top.iter().take(3).collect::<Vec<_>>(), t.elapsed());
            assert!(o.holders > 1000);
        }
    }
}
