// 《交大清朗同行》大模型解释转发函数（Netlify Functions）
// 前端（GitHub Pages）跨域 POST {text}，本函数读服务端环境变量 ZHIPU_API_KEY
// 调用智谱 GLM-4.7-Flash 生成解释。Key 只存在 Netlify 环境变量里，不进仓库/前端。
// 不记录用户文本；任何错误只返回通用错误码，不泄露 key 与上游细节。

const ALLOWED_ORIGINS = new Set([
  "https://cq-blueberry.github.io",
]);

function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.has(origin)) return true;
  // 本地调试：localhost / 127.0.0.1 任意端口
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

function jsonResponse(statusCode, obj, origin) {
  return {
    statusCode,
    headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders(origin) },
    body: JSON.stringify(obj),
  };
}

// 简单内存限流：同一 IP 每分钟最多 10 次（函数实例存活期间有效，够防刷）
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const windowMs = 60 * 1000;
  const arr = (hits.get(ip) || []).filter((t) => now - t < windowMs);
  arr.push(now);
  hits.set(ip, arr);
  if (hits.size > 5000) hits.clear();
  return arr.length > 10;
}

const SYSTEM_PROMPT =
  "你是校园网络文明与反诈辅助分析智能体。用户会给你一段待分析文本（短信、聊天记录或传言）。" +
  "只输出一个 JSON 对象，不要输出任何其他文字、不要用 markdown 代码块。" +
  "字段：summary（字符串，2-3句说明这条内容为什么可疑或不可疑）、" +
  "clues（字符串数组，最多6条，每条指出一个可见风险线索；没有则空数组）、" +
  "actions（字符串数组，3-5条具体可执行的核验/处理步骤，含官方渠道如学校官网、辅导员、96110、12381）、" +
  "evidence（字符串，一段话说明判断依据，方便向同学解释）。" +
  "不得要求用户提交身份证、银行卡、验证码等隐私；不得替代警方、学校或平台的正式结论；" +
  "信息不足时在 summary 中明说无法判断并给出核验路径，不要强行下结论。";

exports.handler = async (event) => {
  const origin = (event.headers && (event.headers.origin || event.headers.Origin)) || "";

  if (!isAllowedOrigin(origin)) {
    return { statusCode: 403, headers: { "Content-Type": "application/json; charset=utf-8" }, body: JSON.stringify({ error: "forbidden" }) };
  }
  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 204, headers: corsHeaders(origin), body: "" };
  }
  if (event.httpMethod !== "POST") {
    return jsonResponse(405, { error: "method_not_allowed" }, origin);
  }

  const ip =
    (event.headers && (event.headers["x-nf-client-connection-ip"] || event.headers["x-forwarded-for"])) || "unknown";
  if (rateLimited(String(ip).split(",")[0].trim())) {
    return jsonResponse(429, { error: "rate_limited" }, origin);
  }

  let text = "";
  try {
    const parsed = JSON.parse(event.body || "{}");
    text = typeof parsed.text === "string" ? parsed.text.trim() : "";
  } catch (e) {
    return jsonResponse(400, { error: "bad_request" }, origin);
  }
  if (!text || text.length > 1000) {
    return jsonResponse(400, { error: "bad_request" }, origin);
  }

  const apiKey = process.env.ZHIPU_API_KEY;
  if (!apiKey) {
    return jsonResponse(502, { error: "model_unavailable", reason: "no_key" }, origin);
  }

  // 免费模型并发限流(429)常见：主模型重试，仍失败切备用免费模型
  const models = ["glm-4.7-flash", "glm-4.7-flash", "glm-4-flash-250414"];
  let data = null, lastStatus = 0, usedModel = models[0];
  for (let i = 0; i < models.length && !data; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, 1500 * i));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 9000);
    try {
      const resp = await fetch("https://open.bigmodel.cn/api/paas/v4/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + apiKey },
        body: JSON.stringify({
          model: models[i],
          temperature: 0.2,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: text },
          ],
        }),
        signal: controller.signal,
      });
      lastStatus = resp.status;
      if (resp.ok) { data = await resp.json(); usedModel = models[i]; }
    } catch (e) { lastStatus = 0; } finally { clearTimeout(timer); }
  }
  if (!data) {
    return jsonResponse(502, { error: "model_unavailable", reason: "upstream_" + lastStatus }, origin);
  }

  let result;
  try {
    const content = data.choices[0].message.content;
    result = JSON.parse(content);
  } catch (e) {
    return jsonResponse(502, { error: "model_unavailable" }, origin);
  }

  const str = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");
  const strArr = (v, n, max) =>
    Array.isArray(v) ? v.filter((x) => typeof x === "string").slice(0, n).map((x) => x.slice(0, max)) : [];
  const out = {
    summary: str(result.summary, 600),
    clues: strArr(result.clues, 6, 200),
    actions: strArr(result.actions, 5, 200),
    evidence: str(result.evidence, 600),
    provider: usedModel,
  };
  if (!out.summary) {
    return jsonResponse(502, { error: "model_unavailable" }, origin);
  }
  return jsonResponse(200, out, origin);
};
