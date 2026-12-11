// 9단계: 에이전트 도구의 Hook에서 실행되는 바이너리. src/hook/hook.ts(Node)와 같은 일을 하되 Node를 띄우지 않아 빠르다.
// 자주 오는 이벤트(도구 사용·요청 제출 등)를 여기서 처리한다:
//   - stdin JSON을 보드의 inbox 폴더에 파일로 남긴다(이름·내용 형식은 hook.ts와 같다).
//   - 보드가 이 세션에 남긴 알림(outbox)이 있으면 맥락으로 돌려준다(E-12).
// 사람의 답을 기다리는 경우(채팅의 권한 묻기, Smart 모드의 위험 명령 확인)는 드물고 오래 걸리므로
// 판단 규칙이 한곳(permissionAsk.ts)에만 있게 Node Hook에 그대로 넘긴다.
// 사용법: agent-board-hook <tool> <inbox 폴더> <node> <hook.js>
// 네트워크를 쓰지 않는다(N-3). 실패해도 에이전트 실행을 막지 않게 늘 0으로 끝난다.

use serde_json::Value;
use std::env;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

const ASK_ENV: &str = "AGENT_BOARD_ASK";
const GUARD_ENV: &str = "AGENT_BOARD_GUARD";

fn main() {
    let args: Vec<String> = env::args().collect();
    if args.get(1).map(String::as_str) == Some("--version") {
        println!("agent-board-hook {}", env!("CARGO_PKG_VERSION"));
        return;
    }
    let _ = run(&args);
}

/// 도구별로 맥락을 넣을 수 있는 이벤트
fn context_events(tool: &str) -> &'static [&'static str] {
    match tool {
        "claude" | "codex" => &["UserPromptSubmit", "PostToolUse", "SessionStart"],
        "cursor" => &["postToolUse", "sessionStart"],
        _ => &[],
    }
}

fn non_empty_env(name: &str) -> Option<String> {
    env::var(name).ok().filter(|v| !v.is_empty())
}

fn run(args: &[String]) -> Option<()> {
    let tool = args.get(1).filter(|s| !s.is_empty())?;
    let inbox = PathBuf::from(args.get(2).filter(|s| !s.is_empty())?);
    let fallback = match (args.get(3), args.get(4)) {
        (Some(node), Some(script)) => Some((node.as_str(), script.as_str())),
        _ => None,
    };

    let mut raw = Vec::new();
    std::io::stdin().read_to_end(&mut raw).ok()?;
    let input: Value = serde_json::from_slice(&raw).ok()?;
    let event = input.get("hook_event_name").and_then(Value::as_str).unwrap_or("");
    let ask = non_empty_env(ASK_ENV);

    // Smart 모드 보호(PreToolUse): 위험한 명령인지와 채팅에 묻기는 Node Hook이 한다. 이 이벤트는 보드 기록에 남기지 않는다.
    if event == "PreToolUse" {
        let command_is_text = input.get("tool_input").and_then(|t| t.get("command")).map_or(false, Value::is_string);
        if tool == "claude" && ask.is_some() && env::var(GUARD_ENV).ok().as_deref() == Some("1") && command_is_text {
            delegate(fallback, tool, &inbox, &raw);
        }
        return Some(());
    }
    // 채팅에서 사람의 답을 기다리는 권한 요청: 기록과 묻기를 모두 Node Hook이 한다(기록이 두 번 남지 않게).
    if event == "PermissionRequest" && (tool == "claude" || tool == "codex") && ask.is_some() {
        delegate(fallback, tool, &inbox, &raw);
        return Some(());
    }

    record(tool, &inbox, &input, &raw)?;
    deliver(tool, &inbox, &input, event);
    Some(())
}

/// Node Hook에 같은 입력을 넘기고 그 출력을 그대로 돌려준다
fn delegate(fallback: Option<(&str, &str)>, tool: &str, inbox: &Path, raw: &[u8]) {
    let Some((node, script)) = fallback else { return };
    let child = Command::new(node)
        .arg(script)
        .arg(tool)
        .arg(inbox)
        .stdin(Stdio::piped())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .spawn();
    let Ok(mut child) = child else { return };
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(raw);
    }
    let _ = child.wait();
}

/// inbox에 이벤트 파일을 남긴다. 이름: <밀리초 15자리>-<단조 시계 ns>-<무작위 8자>.json (hook.ts와 같다)
fn record(tool: &str, inbox: &Path, input: &Value, raw: &[u8]) -> Option<()> {
    let millis = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_millis();
    let name = format!("{:015}-{}-{}", millis, hrtime_ns(), random_hex());
    let mut body = String::from("{");
    body.push_str(&format!("\"tool\":{}", Value::from(tool)));
    body.push_str(&format!(",\"receivedAt\":{}", Value::from(iso_time(millis))));
    if let Ok(v) = env::var("AGENT_BOARD_RUN_ID") {
        body.push_str(&format!(",\"runId\":{}", Value::from(v)));
    }
    if let Ok(v) = env::var("AGENT_BOARD_CARD_ID") {
        body.push_str(&format!(",\"cardId\":{}", Value::from(v)));
    }
    // 보드가 판단용으로 띄운 세션은 카드로 만들지 않는다.
    if env::var("AGENT_BOARD_INTERNAL").ok().as_deref() == Some("1") {
        body.push_str(",\"internal\":true");
    }
    // 입력은 받은 그대로 넣는다(이미 JSON으로 읽힘을 확인했다). 읽지 못하면 다시 쓴다.
    match std::str::from_utf8(raw) {
        Ok(text) => body.push_str(&format!(",\"input\":{}", text.trim())),
        Err(_) => body.push_str(&format!(",\"input\":{}", input)),
    }
    body.push('}');
    fs::create_dir_all(inbox).ok()?;
    let tmp = inbox.join(format!(".{name}.tmp"));
    fs::write(&tmp, body).ok()?;
    fs::rename(&tmp, inbox.join(format!("{name}.json"))).ok()
}

fn session_id(input: &Value) -> Option<&str> {
    // hook.ts: input.session_id ?? input.conversation_id
    let id = match input.get("session_id") {
        Some(v) if !v.is_null() => v,
        _ => input.get("conversation_id")?,
    };
    id.as_str().filter(|s| !s.is_empty())
}

/// runner/outbox.ts의 safe()와 같다. JS의 /[^\w.-]/g는 UTF-16 단위로 바꾸므로 그 수만큼 _를 넣는다
fn safe_session(session: &str) -> String {
    let mut safe = String::new();
    for c in session.chars() {
        if c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '-' {
            safe.push(c);
        } else {
            for _ in 0..c.len_utf16() {
                safe.push('_');
            }
        }
    }
    safe
}

fn is_safe_id(id: &str) -> bool {
    !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// runner/outbox.ts의 takeOutboxSync와 같다: 이 세션의 알림 파일(예전 형식 먼저, 그다음 쓴 순서)을
/// 하나씩 이름을 바꿔 차지한 뒤 읽고 지운다. 가져간 메시지함 id는 taken/<id>로 남긴다.
fn take_outbox(dir: &Path, tool: &str, session: &str) -> Vec<String> {
    let safe = safe_session(session);
    let legacy = format!("{tool}-{safe}.json");
    let prefix = format!("{tool}-{safe}@");
    let Ok(entries) = fs::read_dir(dir) else { return Vec::new() };
    let names: Vec<String> = entries.filter_map(|e| e.ok()?.file_name().into_string().ok()).collect();
    let mut files: Vec<&String> = names.iter().filter(|n| **n == legacy).collect();
    let mut current: Vec<&String> = names.iter().filter(|n| n.starts_with(&prefix) && n.ends_with(".json")).collect();
    current.sort();
    files.extend(current);

    let mut messages = Vec::new();
    for name in files {
        let claimed = dir.join(format!(".{name}.{}.taking", std::process::id()));
        if fs::rename(dir.join(name), &claimed).is_err() {
            continue; // 다른 Hook이 먼저 가져갔다.
        }
        if let Some(body) = fs::read_to_string(&claimed).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) {
            if let Some(list) = body.get("messages").and_then(Value::as_array) {
                messages.extend(list.iter().filter_map(Value::as_str).map(String::from));
            }
            let ids: Vec<&str> = body.get("ids").and_then(Value::as_array).map(|l| l.iter().filter_map(Value::as_str).filter(|id| is_safe_id(id)).collect()).unwrap_or_default();
            if !ids.is_empty() {
                let taken = dir.join("taken");
                let _ = fs::create_dir_all(&taken);
                for id in ids {
                    let _ = fs::File::create(taken.join(id));
                }
            }
        }
        let _ = fs::remove_file(&claimed);
    }
    messages
}

/// 이 세션에 쌓인 알림을 맥락으로 돌려준다
fn deliver(tool: &str, inbox: &Path, input: &Value, event: &str) {
    if !context_events(tool).contains(&event) {
        return;
    }
    let Some(session) = session_id(input) else { return };
    let Some(local) = inbox.parent() else { return };
    let messages = take_outbox(&local.join("outbox"), tool, session);
    if messages.is_empty() {
        return;
    }
    let text = messages.join("\n\n");
    let output = if tool == "cursor" {
        serde_json::json!({ "additional_context": text })
    } else {
        serde_json::json!({ "hookSpecificOutput": { "hookEventName": event, "additionalContext": text } })
    };
    let mut out = std::io::stdout().lock();
    let _ = out.write_all(output.to_string().as_bytes());
    let _ = out.flush();
}

/// 단조 시계(ns). Node의 process.hrtime.bigint()와 같은 시계라 두 Hook이 쓴 이름끼리 앞뒤를 비교할 수 있다
#[cfg(target_os = "macos")]
fn hrtime_ns() -> u64 {
    extern "C" {
        fn clock_gettime_nsec_np(clock_id: u32) -> u64;
    }
    const CLOCK_UPTIME_RAW: u32 = 8;
    unsafe { clock_gettime_nsec_np(CLOCK_UPTIME_RAW) }
}

#[cfg(not(target_os = "macos"))]
fn hrtime_ns() -> u64 {
    // CLOCK_MONOTONIC (libuv가 Linux에서 쓰는 시계)
    #[repr(C)]
    struct Timespec {
        tv_sec: i64,
        tv_nsec: i64,
    }
    extern "C" {
        fn clock_gettime(clock_id: i32, tp: *mut Timespec) -> i32;
    }
    let mut ts = Timespec { tv_sec: 0, tv_nsec: 0 };
    unsafe { clock_gettime(1, &mut ts) };
    (ts.tv_sec as u64) * 1_000_000_000 + ts.tv_nsec as u64
}

fn random_hex() -> String {
    let mut buf = [0u8; 4];
    let ok = fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut buf)).is_ok();
    if !ok {
        let seed = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.subsec_nanos()).unwrap_or(0) ^ std::process::id().rotate_left(16);
        buf = seed.to_le_bytes();
    }
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

/// new Date(ms).toISOString()과 같은 형식: 2026-12-11T06:16:24.123Z
fn iso_time(millis: u128) -> String {
    let ms = (millis % 1000) as u32;
    let secs = (millis / 1000) as i64;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (h, m, s) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    // Howard Hinnant의 civil_from_days
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let mo = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if mo <= 2 { 1 } else { 0 };
    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{m:02}:{s:02}.{ms:03}Z")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_time_matches_javascript() {
        assert_eq!(iso_time(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_time(1_765_433_784_123), "2025-12-11T06:16:24.123Z");
        assert_eq!(iso_time(951_782_400_000), "2000-02-29T00:00:00.000Z");
    }

    #[test]
    fn outbox_name_matches_javascript() {
        assert_eq!(safe_session("a b/c😀"), "a_b_c__");
        assert!(is_safe_id("3f2a-b_c"));
        assert!(!is_safe_id("../x"));
        assert!(!is_safe_id(""));
    }
}
