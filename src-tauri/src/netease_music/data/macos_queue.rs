//! Automatic live queue projection for the selected NetEase source. No private paths/account fields.
use super::queue::{digits, parse, text, QueueReply, QueueSource};
use crate::netease_music::connector::debug_port::macos_evaluate;
use serde_json::Value;
use sha2::{Digest, Sha256};

pub fn read(known: Option<&str>, with_source: bool) -> Result<QueueReply, String> {
    let body = format!("const withSource = {with_source};{}", include_str!("macos-queue.js"));
    let value = macos_evaluate(&body, false)?
        .ok_or("网易云调试端口未开启，请先重启网易云并连接")?;
    map_queue(&value, known)
}

fn map_queue(value: &Value, known: Option<&str>) -> Result<QueueReply, String> {
    if value.get("store") != Some(&Value::Bool(true)) || !value.get("list").is_some_and(Value::is_array) {
        return Err("网易云队列接口未就绪；保留上次显示，稍后重试".into());
    }
    let stamp = format!("mac-{:x}", Sha256::digest(serde_json::to_vec(value).map_err(|_| "队列格式错误")?));
    if known == Some(stamp.as_str()) { return Ok(QueueReply::Unchanged { stamp }); }
    let (tracks, truncated) = parse(value);
    let source = value.get("source").and_then(|source| {
        let id = text(source.get("id"));
        digits(&id).then(|| QueueSource { id, name: text(source.get("name")) })
    });
    Ok(QueueReply::Queue { stamp, tracks,
        truncated: truncated || value.get("truncated") == Some(&Value::Bool(true)), source })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn queue_is_ordered_stamped_and_never_confuses_unavailable_with_empty() {
        let v = json!({"store":true,"list":[
            {"displayOrder":2,"track":{"id":"2","name":"Two"}},
            {"displayOrder":1,"track":{"id":"1","name":"One","duration":120000,"album":{"picUrl":"file:///private/song"}}}
        ],"truncated":true});
        let QueueReply::Queue { tracks, stamp, truncated, source } = map_queue(&v, None).unwrap() else { panic!() };
        assert_eq!(tracks[0].id,"1");
        assert_eq!(tracks[0].duration,Some(120.0));
        assert!(tracks[0].cover_url.is_none() && truncated && source.is_none());
        assert!(matches!(map_queue(&v,Some(&stamp)).unwrap(),QueueReply::Unchanged{..}));
        assert!(map_queue(&json!({"store":false}),None).is_err());
        assert!(map_queue(&json!({"store":true}),None).is_err());
        assert!(matches!(map_queue(&json!({"store":true,"list":[]}),None).unwrap(),QueueReply::Queue{tracks,..} if tracks.is_empty()));
    }
}
