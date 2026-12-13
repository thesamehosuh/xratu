"""Hermes OpenAI-client facade over the packaged Xratu SDK helper."""

import json
import os
import queue
import subprocess
import threading
import time
from pathlib import Path
from types import SimpleNamespace as NS

from agent.memory_provider import spawn_context_thread

from .config import load_settings
from .async_client import AsyncXratuClient
from .protocol import NATIVE_TYPE, ToolBridge, digest, find_resume, parse_control, plain_messages, prompt, pause_notice


class XratuError(RuntimeError):
    def __init__(self, message, *, prestart=False, code='xratu_error'):
        super().__init__(message)
        self.xratu_prestart = prestart
        self.code = code


class Request:
    def __init__(self, settings, request):
        self.cancelled = False
        self.lock = threading.Lock()
        self.process = None
        self.settings = settings
        self.request = request

    def cancel(self):
        with self.lock:
            self.cancelled = True
            if self.process is not None and self.process.poll() is None:
                try:
                    self.process.stdin.write('{"action":"cancel"}\n')
                    self.process.stdin.flush()
                except (OSError, ValueError):
                    pass  # The request owner reaps a concurrently exiting helper.

    def events(self):
        # Node needs OS discovery, not Hermes' bot/provider credentials or NODE_OPTIONS.
        allowed = {'PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME',
                   'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS',
                   'XDG_CURRENT_DESKTOP', 'XDG_SESSION_DESKTOP', 'DESKTOP_SESSION', 'XAUTHORITY',
                   'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TMP', 'TEMP', 'TMPDIR', 'LANG', 'LC_ALL'}
        env = {k: v for k, v in os.environ.items() if k in allowed}
        with self.lock:
            if self.cancelled:
                raise XratuError("Xratu request cancelled before startup")
            try:
                self.process = subprocess.Popen(
                    [self.settings.node, str(Path(__file__).parent / "dist" / "bridge.cjs")],
                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                    text=True, encoding="utf-8", errors="replace", env=env,
                    creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
                )
            except OSError as exc:
                raise XratuError(str(exc), prestart=True) from exc
            self.process.stdin.write(json.dumps(self.request, ensure_ascii=False) + "\n")
            self.process.stdin.flush()
        events = queue.Queue()

        def read():
            try:
                for line in self.process.stdout:
                    events.put(line)
            finally:
                events.put(None)

        reader = spawn_context_thread(read, name="xratu-sdk-output")
        reader.start()
        deadline = time.monotonic() + self.request["timeoutMs"] / 1000 + 10
        result = False
        diagnostic = []
        try:
            while True:
                if time.monotonic() >= deadline:
                    raise XratuError("Xratu SDK helper timed out")
                try:
                    line = events.get(timeout=max(0.01, deadline - time.monotonic()))
                except queue.Empty as exc:
                    raise XratuError("Xratu SDK helper timed out") from exc
                if line is None:
                    break
                try:
                    event = json.loads(line)
                except json.JSONDecodeError:
                    diagnostic.append(line[:1000])
                    continue
                if self.cancelled:
                    raise XratuError("Xratu request cancelled")
                if event.get("type") == "error":
                    raise XratuError(event.get("message", "Xratu request failed"), prestart=event.get('prestart') is True, code=event.get('code'))
                if event.get('type') == 'started':
                    self.identity = event
                if event.get("type") == "result":
                    if time.monotonic() >= deadline:
                        raise XratuError("Xratu SDK helper timed out")
                    result = True
                yield event
            if not result:
                detail = "".join(diagnostic)[:2000]
                token = self.settings.options.get("token")
                if token:
                    detail = detail.replace(token, "[redacted]")
                raise XratuError(f"Xratu SDK helper exited without a result: {detail}")
        finally:
            self.reap()
            reader.join(timeout=2)

    def reap(self):
        proc = self.process
        if proc is None:
            return
        if proc.poll() is None:
            self.cancel()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.terminate()
                try:
                    proc.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=2)
        for pipe in (proc.stdin, proc.stdout):
            try:
                pipe.close()
            except BrokenPipeError:
                # The helper may already have closed stdin after its result.
                pass


def inspect_server(*, ensure=False):
    settings = load_settings()
    request = Request(settings, {"action": "inspect", "options": {**settings.options, 'autoStart': ensure and settings.options['autoStart']}, "timeoutMs": 30000 if ensure else 8000})
    return next(event for event in request.events() if event["type"] == "result")


def catalog(engine=None, provider=None, *, passive=False):
    settings = load_settings()
    request = Request(settings, {'action':'catalog', 'engine':engine, 'provider':provider,
                                 'options':{**settings.options, 'autoStart':False} if passive else settings.options, 'timeoutMs':60000})
    return next(event for event in request.events() if event['type'] == 'result')


def usage(value):
    value = value or {}
    inputs, outputs = int(value.get("inputTokens", 0)), int(value.get("outputTokens", 0))
    return NS(prompt_tokens=inputs, completion_tokens=outputs, total_tokens=inputs + outputs,
              prompt_tokens_details=NS(cached_tokens=int(value.get("cachedTokens", 0))))


class XratuClient:
    HERMES_SKIP_TRANSPORT_WRAP = True
    HERMES_ASYNC_CLIENT = AsyncXratuClient

    def __init__(self, api_key=None, base_url=None, xratu_engine_id=None, **_):
        self.api_key, self.base_url = api_key or "xratu", base_url or "process://xratu"
        self.chat = NS(completions=NS(create=self.create))
        self.is_closed = False
        self.lock = threading.Lock()
        self.requests = set()
        self.engine_override = xratu_engine_id

    def cancel(self):
        with self.lock:
            self.is_closed = True
            for request in self.requests:
                request.cancel()

    def close(self):
        self.cancel()

    def create(self, *, messages, model="xratu", tools=None, tool_choice=None, stream=False, timeout=None, _on_request=None, xratu_proxy_scope='', **kwargs):
        settings = load_settings()
        options = dict(settings.options)
        if self.engine_override:
            options['engineId'] = self.engine_override
            if self.engine_override != 'xratu':
                options.pop('connectionId', None)
        options['modeLimit'] = options['mode']
        # Auxiliary tasks have no tool schema and must not perform native actions.
        from .protocol import is_background_review
        review = is_background_review(messages)
        if not tools or review:
            options["mode"] = "plan"
        effort = kwargs.get("reasoning_effort") or kwargs.get("extra_body", {}).get("reasoning", {}).get("effort")
        if effort and 'thinkingLevel' not in options:
            options["thinkingLevel"] = effort
        seconds = min(settings.timeout, float(timeout)) if isinstance(timeout, (int, float)) and timeout > 0 else settings.timeout
        # Hermes may reveal deferred tools between rounds. New schemas travel in
        # the next user prompt; they must not reset an otherwise unchanged thread.
        binding = digest({"profile": settings.profile, "options": options, "model": model, "has_tools": bool(tools)})
        if review:
            binding = digest({"review": binding})
        resume, offset = find_resume(messages, binding)
        control = parse_control(messages)
        if control and (resume is None or resume["outcome"] == "completed"):
            raise ValueError("There is no matching paused Xratu run in this Hermes conversation")
        bridge = ToolBridge(tools, tool_choice)
        if resume and resume['outcome'] != 'completed':
            bridge.open = resume['bridge_open']
        request = Request(settings, {
            "action": "run", "options": options, "model": model, "timeoutMs": int(seconds * 1000),
            "prompt": prompt(messages[offset:], bridge, continuation=resume is not None),
            "resume": resume, "control": control,
        })
        if xratu_proxy_scope:
            from .proxy import store
            request.request['proxyRoute'] = store().get('route.' + xratu_proxy_scope) or 'direct'
        if _on_request:
            _on_request(request)
        # A title/side question must never replace the conversation's controllable
        # thread with its separate, tool-free Plan thread.
        iterator = self._stream(request, messages, binding, resume, bridge, model,
                                xratu_proxy_scope if tools and not review else '', settings)
        if stream:
            return iterator
        text, reasoning, details, calls, tokens = [], [], None, [], usage(None)
        for chunk in iterator:
            tokens = chunk.usage or tokens
            delta = chunk.choices[0].delta
            if getattr(delta, "content", None):
                text.append(delta.content)
            if getattr(delta, "reasoning_content", None):
                reasoning.append(delta.reasoning_content)
            if getattr(delta, "reasoning_details", None):
                details = delta.reasoning_details
            calls.extend(getattr(delta, "tool_calls", None) or [])
        message = NS(role="assistant", content="".join(text), reasoning_content="".join(reasoning) or None,
                     reasoning="".join(reasoning) or None, reasoning_details=details, tool_calls=calls or None)
        return NS(model=model, choices=[NS(index=0, message=message, finish_reason="tool_calls" if calls else "stop")], usage=tokens)

    def _stream(self, request, messages, binding, resume, bridge, model, proxy_scope, settings):
        with self.lock:
            if self.is_closed:
                raise XratuError("Xratu client is closed")
            self.requests.add(request)
        raw = ""
        visible = ""
        prior = resume.get("raw_text", "") if resume and resume["outcome"] != "completed" else ""
        paused = bool(prior) or resume is not None and resume["outcome"] != "completed"
        try:
            for event in request.events():
                kind = event["type"]
                if kind == 'accepted' and proxy_scope:
                    from .proxy import store, target_binding
                    store().set('target.' + proxy_scope, {'binding': target_binding(settings),
                        'projectId': event['projectId'], 'sessionId': event['sessionId']})
                elif kind == "delta" and not paused:
                    raw += event["text"]
                    part = bridge.feed(event["text"])
                    visible += part
                    if part:
                        yield self._chunk(model, content=part)
                elif kind == "reasoning":
                    yield self._chunk(model, reasoning_content=event["text"])
                elif kind == "result":
                    final = event.get("text", "")
                    if not final.startswith(raw):
                        raise XratuError("Xratu's final response differs from the streamed prefix; no actions were retried")
                    if paused and prior and final.startswith(prior):
                        final = final[len(prior):]
                    if event.get("cancelled"):
                        cleaned, calls = final, []
                    elif event["outcome"] == "completed":
                        cleaned, calls = bridge.finish(final)
                    else:
                        cleaned, calls = final + ("\n\n" if final else "") + pause_notice(event), []
                    if not cleaned.startswith(visible):
                        raise XratuError("Xratu tool bridge changed already-streamed text")
                    suffix = cleaned[len(visible):]
                    if suffix:
                        yield self._chunk(model, content=suffix)
                    state = {"version": 1, "binding": binding,
                             "raw_text": event.get("text", "") if event['outcome'] != 'completed' else '',
                             "bridge_open": bridge.open,
                             **{k: event[k] for k in ("outcome", "projectId", "sessionId", "runId")}}
                    assistant = {"role": "assistant", "content": cleaned}
                    if calls:
                        assistant["tool_calls"] = calls
                    # Hash only material the Hermes transport preserves on subsequent turns.
                    state["prefix"] = digest(plain_messages([*messages, assistant]))
                    delta = {"reasoning_details": [{"type": NATIVE_TYPE, "data": state}]}
                    if calls:
                        delta["tool_calls"] = [NS(index=i, **{**call, "function": NS(**call["function"])}) for i, call in enumerate(calls)]
                    yield self._chunk(model, finish="tool_calls" if calls else "stop", tokens=usage(event.get("usage")), **delta)
        finally:
            request.reap()
            with self.lock:
                self.requests.discard(request)

    @staticmethod
    def _chunk(model, finish=None, tokens=None, **delta):
        return NS(model=model, choices=[NS(index=0, delta=NS(**delta), finish_reason=finish)], usage=tokens)
