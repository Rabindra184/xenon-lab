//! Contract test: the shared protocol fixtures, also run by the TypeScript Hub's tests.

use serde_json::Value;
use std::path::PathBuf;
use xenon_proto::{encode, parse, parse_hub_message, Body, ProtocolError};

fn fixtures(name: &str) -> Vec<Value> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../proto/node-v1/fixtures")
        .join(name);
    let text = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
    serde_json::from_str(&text).unwrap()
}

#[test]
fn accepts_every_valid_fixture_and_round_trips_it() {
    let valid = fixtures("valid.json");
    assert!(valid.len() >= 10);
    for (index, fixture) in valid.iter().enumerate() {
        let parsed = parse(&fixture.to_string())
            .unwrap_or_else(|e| panic!("valid fixture {index} rejected: {e}"));
        assert_eq!(parsed.body.type_name(), fixture["type"], "fixture {index}");
        let again = parse(&encode(parsed.seq, &parsed.body)).unwrap();
        assert_eq!(again, parsed, "fixture {index} does not round-trip");
    }
}

#[test]
fn reads_the_capture_ca_answer_of_automation_start() {
    use xenon_proto::{AutomationStartResult, CaptureCaStatus};
    let fixture = fixtures("valid.json")
        .into_iter()
        .find(|m| m["payload"]["command_id"] == "cmd-automation-capture")
        .unwrap();
    let result: AutomationStartResult =
        serde_json::from_value(fixture["payload"]["result"].clone()).unwrap();
    let capture = result.capture.clone().unwrap();
    assert_eq!(capture.ca, CaptureCaStatus::NotInstalled);
    assert_eq!(capture.reason, Some(xenon_proto::CaptureCaReason::NoRoot));
    assert_eq!(
        serde_json::to_value(&result).unwrap(),
        fixture["payload"]["result"]
    );
}

#[test]
fn reads_a_real_phone_set_up_for_the_capture_ca() {
    use xenon_proto::AutomationStartResult;
    let fixture = fixtures("valid.json")
        .into_iter()
        .find(|m| m["payload"]["command_id"] == "cmd-automation-capture-user-ca")
        .unwrap();
    let result: AutomationStartResult =
        serde_json::from_value(fixture["payload"]["result"].clone()).unwrap();
    assert_eq!(
        result.capture.clone().unwrap().reason,
        Some(xenon_proto::CaptureCaReason::UserCa)
    );
    assert_eq!(
        serde_json::to_value(&result).unwrap(),
        fixture["payload"]["result"]
    );
}

#[test]
fn reads_the_network_answer_of_automation_start() {
    use xenon_proto::AutomationStartResult;
    let fixture = fixtures("valid.json")
        .into_iter()
        .find(|m| m["payload"]["command_id"] == "cmd-automation-network")
        .unwrap();
    let result: AutomationStartResult =
        serde_json::from_value(fixture["payload"]["result"].clone()).unwrap();
    let network = result.network.clone().unwrap();
    assert_eq!(network["app_traffic"], "shaped");
    assert_eq!(network["via"], "vpn");
    assert_eq!(
        serde_json::to_value(&result).unwrap(),
        fixture["payload"]["result"]
    );
}

#[test]
fn reads_the_udp_loss_of_automation_starts_network_answer() {
    use xenon_proto::AutomationStartResult;
    for (id, loss, reason) in [
        ("cmd-automation-network-loss", Some(20_000), None),
        ("cmd-automation-network-console-loss", None, Some("console")),
    ] {
        let fixture = fixtures("valid.json")
            .into_iter()
            .find(|m| m["payload"]["command_id"] == id)
            .unwrap();
        let result: AutomationStartResult =
            serde_json::from_value(fixture["payload"]["result"].clone()).unwrap();
        let network = result.network.clone().unwrap();
        assert_eq!(network.get("loss_ppm").and_then(|v| v.as_u64()), loss);
        assert_eq!(
            network
                .get("loss_not_applied")
                .and_then(|n| n["reason"].as_str()),
            reason,
            "{id}"
        );
        assert_eq!(
            serde_json::to_value(&result).unwrap(),
            fixture["payload"]["result"]
        );
    }
}

#[test]
fn reads_the_app_answer_of_automation_start() {
    use xenon_proto::AutomationStartResult;
    let fixture = fixtures("valid.json")
        .into_iter()
        .find(|m| m["payload"]["command_id"] == "cmd-automation-app")
        .unwrap();
    let result: AutomationStartResult =
        serde_json::from_value(fixture["payload"]["result"].clone()).unwrap();
    let app = result.app.clone().unwrap();
    assert_eq!(app.path, "/var/xenon/session-apps/0a1b2c.apk");
    assert_eq!(
        serde_json::to_value(&result).unwrap(),
        fixture["payload"]["result"]
    );
}

#[test]
fn rejects_every_invalid_fixture() {
    for fixture in fixtures("invalid.json") {
        let why = fixture["why"].as_str().unwrap();
        assert!(
            parse(&fixture["message"].to_string()).is_err(),
            "accepted: {why}"
        );
    }
}

#[test]
fn reports_an_unsupported_version_distinctly() {
    let text = r#"{"protocol_version":2,"seq":0,"type":"node.heartbeat","payload":{}}"#;
    assert_eq!(parse(text), Err(ProtocolError::UnsupportedVersion(2)));
}

#[test]
fn keeps_a_64_bit_fencing_token_exact() {
    let command = fixtures("valid.json")
        .into_iter()
        .find(|m| m["type"] == "command")
        .unwrap();
    match parse_hub_message(&command.to_string()).unwrap().body {
        Body::Command(c) => assert_eq!(c.fencing_token(), 9_007_199_254_740_993),
        other => panic!("expected a command, got {other:?}"),
    }
}

#[test]
fn a_node_refuses_messages_only_a_node_may_send() {
    let text = r#"{"protocol_version":1,"seq":0,"type":"node.heartbeat","payload":{}}"#;
    assert!(parse_hub_message(text).is_err());
}

#[test]
fn media_channel_messages_match_the_schema_shape() {
    use xenon_proto::{
        encode_media_frame, InputEvent, MediaInput, MediaKeyframeRequest, MediaMeta, TouchAction,
    };
    let meta = serde_json::to_value(MediaMeta {
        codec: "h264".into(),
        width: 576,
        height: 1280,
    })
    .unwrap();
    assert_eq!(
        meta,
        serde_json::json!({"type": "stream.meta", "codec": "h264", "width": 576, "height": 1280})
    );

    let touch: MediaInput = serde_json::from_str(
        r#"{"type":"input","fencing_token":"7","event":{"kind":"touch","action":"move","x":10.5,"y":20}}"#,
    )
    .unwrap();
    assert_eq!(
        touch.event,
        InputEvent::Touch {
            action: TouchAction::Move,
            x: 10.5,
            y: 20.0
        }
    );
    let key: MediaInput = serde_json::from_str(
        r#"{"type":"input","fencing_token":"7","event":{"kind":"key","keycode":3}}"#,
    )
    .unwrap();
    assert_eq!(key.event, InputEvent::Key { keycode: 3 });
    let scroll: MediaInput = serde_json::from_str(
        r#"{"type":"input","fencing_token":"7","event":{"kind":"scroll","x":1,"y":2,"dx":0,"dy":-1.5}}"#,
    )
    .unwrap();
    assert_eq!(
        scroll.event,
        InputEvent::Scroll {
            x: 1.0,
            y: 2.0,
            dx: 0.0,
            dy: -1.5
        }
    );
    let paste: MediaInput = serde_json::from_str(
        r#"{"type":"input","fencing_token":"7","event":{"kind":"paste","text":"hé"}}"#,
    )
    .unwrap();
    assert_eq!(paste.event, InputEvent::Paste { text: "hé".into() });
    assert!(serde_json::from_str::<MediaInput>(
        r#"{"type":"input","fencing_token":"7","event":{"kind":"shell"}}"#
    )
    .is_err());

    assert_eq!(
        serde_json::from_str::<MediaKeyframeRequest>(r#"{"type":"stream.keyframe"}"#).unwrap(),
        MediaKeyframeRequest::Request
    );
    // Neither reads as the other: input is never mistaken for a keyframe request.
    assert!(serde_json::from_str::<MediaKeyframeRequest>(
        r#"{"type":"input","fencing_token":"7","event":{"kind":"key","keycode":3}}"#
    )
    .is_err());
    assert!(serde_json::from_str::<MediaInput>(r#"{"type":"stream.keyframe"}"#).is_err());
    assert_eq!(
        serde_json::to_value(MediaKeyframeRequest::Request).unwrap(),
        serde_json::json!({"type": "stream.keyframe"})
    );

    let frame = encode_media_frame(false, true, 0x0102, &[0, 0, 0, 1, 0x65]);
    assert_eq!(frame, vec![0x02, 0, 0, 0, 0, 0, 0, 1, 2, 0, 0, 0, 1, 0x65]);
}

#[test]
fn tunnel_messages_match_the_schema_shape() {
    use xenon_proto::{TunnelRequest, TunnelResponse};
    let request: TunnelRequest = serde_json::from_str(
        r#"{"type":"http.request","id":3,"method":"POST","path":"/session","body":"{}"}"#,
    )
    .unwrap();
    assert_eq!(
        (request.id, request.method.as_str(), request.body.as_deref()),
        (3, "POST", Some("{}"))
    );
    assert_eq!(request.evidence, None);
    let own: TunnelRequest = serde_json::from_str(
        r#"{"type":"http.request","id":4,"method":"GET","path":"/session/a/source","evidence":false}"#,
    )
    .unwrap();
    assert_eq!(own.evidence, Some(false));
    assert_eq!(own.trace, None);
    // The Hub's command span (docs/adr/0040), round-tripped as sent.
    let text = r#"{"type":"http.request","id":5,"method":"GET","path":"/session/a/source","trace":{"traceparent":"00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01","tracestate":"vendor=opaque"}}"#;
    let traced: TunnelRequest = serde_json::from_str(text).unwrap();
    let trace = traced.trace.clone().unwrap();
    assert_eq!(
        trace.traceparent,
        "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
    );
    assert_eq!(trace.tracestate.as_deref(), Some("vendor=opaque"));
    assert_eq!(
        serde_json::to_value(&traced).unwrap(),
        serde_json::from_str::<Value>(text).unwrap()
    );
    // A trace the Node cannot read never costs the command: it reads as absent.
    for trace in [r#"{"traceparent":7}"#, r#""x""#, "null", "{}"] {
        let text = format!(
            r#"{{"type":"http.request","id":6,"method":"GET","path":"/session/a/source","trace":{trace}}}"#
        );
        let request: TunnelRequest =
            serde_json::from_str(&text).unwrap_or_else(|e| panic!("{trace}: {e}"));
        assert_eq!((request.id, request.trace), (6, None), "{trace}");
    }
    let response = serde_json::to_value(TunnelResponse {
        id: 3,
        status: 200,
        body: "{\"value\":null}".into(),
    })
    .unwrap();
    assert_eq!(
        response,
        serde_json::json!({"type": "http.response", "id": 3, "status": 200, "body": "{\"value\":null}"})
    );
}

#[test]
fn every_command_type_is_the_schema_enum_and_its_wire_name() {
    use xenon_proto::CommandType;
    let path =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../proto/node-v1/protocol.schema.json");
    let schema: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let names: Vec<String> = schema["definitions"]["Command"]["properties"]["payload"]
        ["properties"]["command_type"]["enum"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_string())
        .collect();
    let ours: Vec<String> = CommandType::ALL
        .iter()
        .map(|c| c.wire_name().to_string())
        .collect();
    assert_eq!(ours, names);
    for kind in CommandType::ALL {
        assert_eq!(serde_json::to_value(kind).unwrap(), kind.wire_name());
    }
}

#[test]
fn a_hello_without_supported_commands_still_parses() {
    let text = r#"{"protocol_version":1,"seq":0,"type":"node.hello","payload":{"name":"n","agent_version":"0.1.0","host_platform":"linux"}}"#;
    match parse(text).unwrap().body {
        Body::NodeHello(hello) => assert_eq!(hello.supported_commands, None),
        other => panic!("expected a hello, got {other:?}"),
    }
}
