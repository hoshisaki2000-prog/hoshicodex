const fallback = Object.freeze({
  category: 'unknown',
  message: '暂时没能连上模型。请稍后重试，或在设置中检查当前提供商。',
});

// Match only messages generated locally. Upstream diagnostics can contain
// credentials or conversation text, so never return an arbitrary Error.message.
const failures = new Map();
function add(category, message, ...sources) {
  const failure = Object.freeze({ category, message });
  for (const source of sources) failures.set(source, failure);
  return failure;
}

add('tool_output', '模型尝试调用工具，Dot 本次回复未完成，请重试。需要执行任务时请使用「交给 Codex」。',
  '测试请求只接受文本回复。', '纯对话兼容模式只接受文本回复。');
add('authentication', '提供商认证失败，请检查管理员配置的 API 密钥。',
  '认证失败，请检查密钥。', '提供商拒绝了认证，请检查密钥。');
add('client_restricted', '提供商未接受当前客户端，请检查该渠道的客户端限制。',
  '提供商仅允许指定客户端，当前请求的客户端类型未被接受，请检查渠道的客户端限制。');
add('permission', '提供商拒绝访问，请检查管理员配置的模型和接口权限。',
  '提供商拒绝访问，请检查模型和接口权限。');
add('balance', '提供商账户余额不足，请检查计费设置后重试。',
  '账户余额不足，请检查提供商的计费设置。');
add('model_unavailable', '接口或模型不存在，请检查管理员配置的地址、协议与模型。',
  '接口或模型不存在，请核对地址、协议与模型。', '当前模型不可用，请切换模型。');
add('rate_limited', '提供商请求受限，请稍后重试或检查额度。',
  '提供商请求受限，请稍后重试或检查额度。', 'Codex 暂时达到使用限制，请稍后重试。');
add('rate_limited', '提供商暂时限流，已保留收到的内容，请稍后继续。',
  '提供商暂时限流，已保留收到的内容，请稍后继续。');
add('quota_exceeded', '提供商可用额度不足，请检查余额或用量上限后继续。',
  '提供商可用额度不足，请检查余额或用量上限后继续。');
add('provider_unavailable', '提供商暂时不可用，本次尝试已结束，请稍后重试。',
  '提供商暂时不可用，请稍后重试。');
add('connection', '暂时无法连接提供商，请检查接口地址或稍后重试。',
  '无法连接提供商，请检查接口地址或稍后重试。', '无法解析接口域名，请检查地址。',
  '模型连接在回复开始前中断，请稍后重试。', '接收模型回复失败，请稍后重试。',
  '模型连接中断，请稍后重试。');
const timeout = add('timeout', '模型回复超时，本次尝试已结束，请稍后重试。',
  '模型回复超时，请稍后重试。', '模型长时间未返回有效进度，请稍后重试。',
  '上游重试已达到等待上限，请稍后重试。', '本轮处理超时，已停止生成。');
add('protocol', '模型返回的数据格式不兼容，请检查接口协议或稍后重试。',
  '模型服务返回了无效的流式数据，请检查接口协议。',
  '请求格式不受支持，请检查模型和接口协议。');
add('context_full', 'Dot 对话已超过提供商的上下文或会话限制，请清空 Dot 对话后重试。',
  '对话上下文已满，正在准备压缩后继续。',
  '对话已超出上下文长度，请新建对话。',
  '当前会话已达到提供商的回复次数上限，请压缩上下文后继续，或新建对话。');
add('empty_reply', '本次没有收到完整的 Dot 回复，请重试。',
  '暂时没有收到 Dot 的回复。', 'Codex 在完成回复前退出。');
add('reply_too_long', '本次回复过长，请缩小问题范围后重试。',
  '模型回复过长，请缩短请求。', '纯对话回复过长，请缩短请求。');
add('runtime', 'Dot 的 Codex 执行环境未能启动，请检查服务配置后重试。',
  '无法启动 Codex，请检查服务配置。', 'Codex 启动超时。');
add('not_configured', '请先由管理员配置并启用模型提供商。',
  '请先选择提供商。', '请先配置提供商。', '请先在设置中添加并启用 API 提供商。');

export function dotFailure(error) {
  return failures.get(error?.message) || (error?.name === 'TimeoutError' ? timeout : fallback);
}
