#!/usr/bin/env python3
"""Magic-MCP stdio 客户端(vendor 自包含,LD-037)。

启动形态(0.2.9 实测):
    node <dist/index.js> --url=https://mastergo.com --token=<PAT>
坑:必须显式传 --url,否则 API 域名取空串,所有工具报「无效的URL格式: 。」
"""
import json
import os
import subprocess
import threading

DEFAULT_BIN = os.path.expanduser(
    "~/.local/magic-mcp/node_modules/@mastergo/magic-mcp/dist/index.js")


class MagicMcp:
    def __init__(self, token, url="https://mastergo.com", bin_path=None):
        self.token = token
        self.bin = bin_path or os.environ.get("MG_MCP_BIN", DEFAULT_BIN)
        if not os.path.exists(self.bin):
            raise FileNotFoundError(
                f"magic-mcp 未安装: {self.bin}\n"
                "执行: npm install --registry=https://registry.npmmirror.com "
                "@mastergo/magic-mcp@0.2.9  (装到 ~/.local/magic-mcp)")
        self.proc = subprocess.Popen(
            ["node", self.bin, f"--url={url}", f"--token={token}"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, text=True)
        self._next_id = 1
        if self.proc.stderr is not None:
            self._stderr_drain = threading.Thread(
                target=lambda: [self.proc.stderr.readline() for _ in iter(int, 1)],
                daemon=True)
            self._stderr_drain.start()
        self._rpc("initialize", {"protocolVersion": "2024-11-05",
                                 "capabilities": {},
                                 "clientInfo": {"name": "yxspec-ui", "version": "1.0"}},
                 notify=False)
        self.proc.stdin.write(json.dumps(
            {"jsonrpc": "2.0", "method": "notifications/initialized"}) + "\n")
        self.proc.stdin.flush()

    def _rpc(self, method, params, notify=False):
        msg = {"jsonrpc": "2.0", "method": method}
        rid = None
        if not notify:
            rid = self._next_id
            self._next_id += 1
            msg["id"] = rid
        msg["params"] = params
        self.proc.stdin.write(json.dumps(msg) + "\n")
        self.proc.stdin.flush()
        if notify:
            return None
        while True:
            line = self.proc.stdout.readline()
            if not line.strip():
                raise RuntimeError(f"MCP 无响应: {method}")
            try:
                resp = json.loads(line)
            except json.JSONDecodeError:
                continue
            if resp.get("id") == rid:
                if "error" in resp:
                    raise RuntimeError(f"MCP error: {resp['error']}")
                return resp.get("result")

    def call(self, tool, arguments):
        result = self._rpc("tools/call", {"name": tool, "arguments": arguments})
        if result.get("isError"):
            texts = "".join(c.get("text", "") for c in result.get("content", []))
            raise RuntimeError(f"{tool} 失败: {texts[:500]}")
        texts = [c.get("text", "") for c in result.get("content", [])
                 if c.get("type") == "text"]
        raw = "\n".join(texts)
        try:
            return json.loads(raw)
        except json.JSONDecodeError:
            # MCP error -32602 等校验错误直接以文本返回
            raise RuntimeError(f"{tool} 返回非 JSON: {raw[:500]}")

    def page_layers(self, file_id, layer_id):
        return self.call("mcp__getPageLayers",
                         {"fileId": file_id, "layerId": layer_id})

    def get_dsl(self, file_id, layer_id):
        return self.call("mcp__getDsl", {"fileId": file_id, "layerId": layer_id})

    def close(self):
        try:
            self.proc.terminate()
        except Exception:
            pass

    def __enter__(self):
        return self

    def __exit__(self, *a):
        self.close()
