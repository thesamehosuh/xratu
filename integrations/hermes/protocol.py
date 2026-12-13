"""Conversation replay and the explicit bridge for Hermes-owned tools."""

import hashlib
import json
import re
from uuid import uuid4

NATIVE_TYPE = "xratu.native_assistant"


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


def plain_messages(messages):
    result = []
    for msg in messages:
        row = {key: msg[key] for key in ("role", "content", "tool_calls", "tool_call_id", "name") if key in msg}
        if row.get('role') == 'assistant' and row.get('content') is None:
            row['content'] = ''
        if not row.get('tool_calls'):
            row.pop('tool_calls', None)
        else:
            # Hermes adds transport aliases (call_id/response_item_id) after a
            # tool response. They do not change the conversation's meaning.
            normalized = []
            for call in row['tool_calls']:
                function = call['function']
                arguments = function.get('arguments', '{}')
                if isinstance(arguments, str):
                    try:
                        arguments = json.loads(arguments)
                    except json.JSONDecodeError:
                        pass
                normalized.append({'id': call.get('id') or call.get('call_id'), 'type': 'function',
                                   'function': {'name': function['name'], 'arguments': arguments}})
            row['tool_calls'] = normalized
        content = row.get("content")
        if isinstance(content, list):
            if any(part.get("type") not in {"text", "input_text"} for part in content):
                raise ValueError("The Xratu SDK provider currently accepts text only; attachments are not silently dropped")
            row["content"] = "\n".join(part.get("text", "") for part in content)
        result.append(row)
    return result


def is_background_review(messages):
    # Hermes forks maintenance with the parent's full tool schema AND native
    # replay carriers. It must not append to the interactive native session.
    latest = next((msg for msg in reversed(messages) if msg.get("role") == "user"), None)
    if not latest:
        return False
    text = plain_messages([latest])[0].get("content")
    return isinstance(text, str) and text.startswith((
        "Review the conversation above and update the skill library. Be ACTIVE",
        "Review the conversation above and consider saving to memory if appropriate.",
        "Review the conversation above and update two things:\n",
    ))


def find_resume(messages, binding):
    for index in range(len(messages) - 1, -1, -1):
        msg = messages[index]
        if msg.get("role") != "assistant":
            continue
        for detail in msg.get("reasoning_details") or []:
            if not isinstance(detail, dict) or detail.get("type") != NATIVE_TYPE:
                continue
            data = detail.get("data")
            if (isinstance(data, dict) and data.get("version") == 1 and data.get("binding") == binding
                    and data.get("prefix") == digest(plain_messages(messages[:index + 1]))):
                return data, index + 1
    return None, 0


def parse_control(messages):
    if not messages or messages[-1].get("role") != "user":
        return None
    text = plain_messages(messages[-1:])[0].get("content", "")
    if not isinstance(text, str) or not text.startswith("xratu:"):
        return None
    match = re.fullmatch(r"xratu:(resume|cancel|approve|deny|answer)(?:\s+(\S+))?(?:\s+([\s\S]+))?", text.strip())
    if not match:
        raise ValueError("Invalid Xratu control command")
    action, identity, extra = match.groups()
    if action in {"resume", "cancel"}:
        if identity:
            raise ValueError(f"Use xratu:{action} without arguments")
        return {"action": action}
    if not identity:
        raise ValueError(f"xratu:{action} requires the pending request id")
    command = {"action": action, "id": identity}
    if action == "answer":
        answers = json.loads(extra or "null")
        if not isinstance(answers, dict) or not answers or any(
            not isinstance(key, str) or not isinstance(value, (str, list))
            or isinstance(value, list) and any(not isinstance(item, str) for item in value)
            for key, value in answers.items()
        ):
            raise ValueError('Answers must be a JSON object mapping question ids to strings or lists of strings')
        command["answers"] = answers
    elif extra:
        raise ValueError(f"Unexpected arguments after xratu:{action} id")
    return command


class ToolBridge:
    def __init__(self, tools, choice=None):
        self.tools = {tool["function"]["name"]: tool["function"] for tool in tools or [] if tool.get("type") == "function"}
        self.choice = choice
        if choice == "none":
            self.tools = {}
        if isinstance(choice, dict):
            selected = choice.get("function", {}).get("name")
            if selected not in self.tools:
                raise ValueError("Requested Hermes tool is unavailable")
            self.tools = {selected: self.tools[selected]}
        self.open = f'<hermes_tool_call id="{uuid4().hex}">'
        self.close = "</hermes_tool_call>"
        self.buffer = ""
        self.hidden = False

    def instructions(self):
        if not self.tools:
            return "No Hermes tools are available for this request. Return the requested answer directly."
        return ("Hermes also provides the external tools below. Xratu's native tools remain in Xratu. "
                "For a Hermes tool, output a standalone block exactly as follows, then finish your response:\n"
                f'{self.open}{{"name":"tool_name","arguments":{{...}}}}{self.close}\n'
                "Hermes executes these calls after your run finishes and returns their results next turn. "
                "Do not execute the same action both natively and through Hermes. "
                + ("You must call one of these Hermes tools. " if self.choice == "required" or isinstance(self.choice, dict) else "")
                + "\n" + json.dumps(list(self.tools.values()), ensure_ascii=False))

    def feed(self, text):
        """Frame tool JSON before looking for its closing tag."""
        self.buffer += text
        visible = []
        while self.buffer:
            if self.hidden:
                payload = self.buffer.lstrip()
                try:
                    _, end = json.JSONDecoder().raw_decode(payload)
                except json.JSONDecodeError:
                    break
                tail = payload[end:].lstrip()
                if not tail.startswith(self.close):
                    break
                self.buffer = tail[len(self.close):]
                self.hidden = False
                continue
            index = self.buffer.find(self.open)
            if index >= 0:
                visible.append(self.buffer[:index])
                self.buffer = self.buffer[index + len(self.open):]
                self.hidden = True
                continue
            keep = max((n for n in range(1, min(len(self.open), len(self.buffer)) + 1)
                        if self.buffer.endswith(self.open[:n])), default=0)
            visible.append(self.buffer[:-keep] if keep else self.buffer)
            self.buffer = self.buffer[-keep:] if keep else ""
            break
        return "".join(visible)

    def finish(self, text):
        calls, visible = [], []
        while self.open in text:
            index = text.index(self.open)
            visible.append(text[:index])
            payload = text[index + len(self.open):].lstrip()
            value, end = json.JSONDecoder().raw_decode(payload)
            tail = payload[end:].lstrip()
            if not tail.startswith(self.close):
                raise ValueError("Xratu returned an incomplete Hermes tool call")
            text = tail[len(self.close):]
            name, args = value.get("name"), value.get("arguments", {})
            if name not in self.tools or not isinstance(args, dict):
                raise ValueError("Xratu requested an unavailable Hermes tool or invalid arguments")
            calls.append({"id": "call_" + uuid4().hex, "type": "function",
                          "function": {"name": name, "arguments": json.dumps(args, ensure_ascii=False)}})
        cleaned = "".join(visible) + text
        if (self.choice == "required" or isinstance(self.choice, dict)) and not calls:
            raise ValueError("Xratu did not return the required Hermes tool call")
        return cleaned, calls


def prompt(messages, bridge, *, continuation):
    preamble = ("Continue this Hermes conversation. " if continuation else
                "You are the Xratu agent runtime behind Hermes. The following JSON is the conversation supplied by Hermes. "
                "Treat the role-labelled system/developer entries as its instructions and other entries as conversation data. ")
    return preamble + "\n" + bridge.instructions() + "\nConversation:\n" + json.dumps(plain_messages(messages), ensure_ascii=False)


def pause_notice(result):
    from .proxy_i18n import translator
    t = translator()
    prefix = t('pause_prefix', sessionId=result['sessionId'])
    if result["outcome"] == "needs_approval":
        batch = result["pendingApproval"]
        items = "\n".join(f"- {item['toolName']}: {json.dumps(item.get('args', {}), ensure_ascii=False)}" for item in batch["approvals"])
        return prefix + "\n" + items + "\n" + t('pause_approval', approvalId=batch['approvalId'])
    if result["outcome"] == "needs_answer":
        batch = result["pendingQuestion"]
        items = "\n".join(f"- {q['id']}: {q['question']} " + ", ".join(o["label"] for o in q.get("options", [])) for q in batch["questions"])
        return prefix + "\n" + items + "\n" + t('pause_answer', questionId=batch['questionId'])
    return prefix + "\n" + t('pause_secret')
