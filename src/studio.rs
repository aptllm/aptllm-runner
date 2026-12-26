use crate::search::Point;
use anyhow::{Context, Result, ensure};
use connectllm::prelude::*;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::time::timeout;

pub struct Studio {
    client: Client,
    model: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Decision {
    choice: usize,
}

fn parse(text: &str, n: usize) -> Result<usize> {
    let decision: Decision = serde_json::from_str(text).context("Invalid model response")?;
    ensure!(decision.choice < n, "Selection outside offered menu");
    Ok(decision.choice)
}

impl Studio {
    pub async fn open(model: String, port: u16) -> Result<Self> {
        let url = format!("http://127.0.0.1:{port}");
        let client = Client::builder()
            .without_retry()
            .with_lmstudio("studio", &url)?
            .with_openai_chat(
                "choose",
                format!("{url}/v1"),
                Arc::new(NoAuthSigner::localhost()),
            )?
            .build();
        let context = CallContext::pinned("studio", "");
        let models = timeout(
            Duration::from_secs(5),
            client.list_local_models(&context, "studio"),
        )
        .await??;
        ensure!(
            models.iter().any(|m| m.loaded && m.id == model),
            "Model {model} is not loaded in LM Studio"
        );
        Ok(Self { client, model })
    }
    pub async fn choose(
        &self,
        history: Value,
        choices: &[Point],
        maxima: &[u32],
        direction: &str,
    ) -> Result<usize> {
        let prompt = json!({"direction":direction,"integer_maxima":maxima,"history":history,"choices":choices});
        let mut reasoning = ReasoningConfig::default();
        reasoning.effort = Some(ReasoningEffort::None);
        let req=ChatRequest::new(self.model.clone(),vec![Message::user(prompt.to_string())])
       .with_system("Choose a zero-based index into choices. History lists tried coordinate vectors and scores. Min means lower is better, max means higher is better. Balance exploration with refining promising points. Respond only with the requested JSON. /no_think")
       .with_reasoning(reasoning).with_max_output_tokens(128)
       .with_response_format(ResponseFormat::JsonSchema{name:"choice".into(),description:None,strict:true,
         schema:json!({"type":"object","additionalProperties":false,"properties":{"choice":{"type":"integer","enum":(0..choices.len()).collect::<Vec<_>>()}},"required":["choice"]})});
        let ctx = CallContext::pinned("choose", &self.model);
        let response = timeout(Duration::from_secs(20), self.client.chat(&ctx, req)).await??;
        parse(&response.text(), choices.len())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_menu_indices() {
        assert_eq!(parse(r#"{"choice":2}"#, 3).unwrap(), 2);
        for text in [
            r#"{"choice":3}"#,
            r#"{"choice":0,"cmd":"x"}"#,
            r#"{"choice":-1}"#,
            "0",
        ] {
            assert!(parse(text, 3).is_err());
        }
    }
}
