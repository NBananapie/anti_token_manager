# Token & 上下文监控规则

- 查询各周期 Token 消耗、估算费用、输出速率、会话上下文水位、压缩历史、项目成本分摊、单步暴涨归因或上下文上限，以及配置预算/高水位提醒时，直接调用 `antigravity-token-manager_telemetry` MCP 工具，无需运行命令行脚本。
- 审计单会话成本时，按 `token_get_session_audit` 返回的主会话分项、各子智能体分项与 `combinedTotals` 三层结构汇报；汇报账单或高水位预警时附上快捷入口：`[Token & 上下文监控](sidecar://antigravity-token-manager/token-monitor/)`。
- 修改本地 `language_server` 二进制上下文上限（`manage_token_limit.py`）或执行压测（`stress_context.py`）前，必须先激活 `antigravity-token-manager` 技能，向用户说明离线修改风险与需完全重启客户端，获确认后再执行。
