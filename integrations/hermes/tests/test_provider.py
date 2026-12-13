import concurrent.futures
import asyncio
from dataclasses import replace
import importlib
import json
import os
from pathlib import Path
import re
import tempfile
import time
import unittest
import signal
import select
from unittest.mock import patch

from hermes_constants import set_hermes_home_override

os.environ['HERMES_HOME'] = os.environ['XRATU_HERMES_TEST_HOME']
set_hermes_home_override(os.environ['HERMES_HOME'])
from providers import get_provider_profile

PROFILE = get_provider_profile('xratu')
CLIENT = importlib.import_module(PROFILE.__class__.__module__ + '.client')
PROTOCOL = importlib.import_module(PROFILE.__class__.__module__ + '.protocol')
TOOLS = [{'type': 'function', 'function': {'name': 'fixture_echo', 'description': 'Echo text',
          'parameters': {'type': 'object', 'properties': {'text': {'type': 'string'}}}}}]


def assistant(response):
    msg = response.choices[0].message
    result = {'role': 'assistant', 'content': msg.content, 'reasoning_details': msg.reasoning_details}
    if msg.tool_calls:
        result['tool_calls'] = [{'id': c.id, 'type': c.type, 'function': vars(c.function)} for c in msg.tool_calls]
    return result


def state(response):
    return response.choices[0].message.reasoning_details[0]['data']


class ProviderTests(unittest.TestCase):
    def setUp(self):
        self.client = PROFILE.create_client()

    def tearDown(self):
        self.client.close()

    def ask(self, text='TEST:HELLO', history=None, **kwargs):
        return self.client.chat.completions.create(model='xratu', messages=[*(history or []), {'role': 'user', 'content': text}], **kwargs)

    def test_discovery_alias_and_runtime_resolution(self):
        from hermes_cli.runtime_provider import resolve_runtime_provider
        self.assertIs(PROFILE, get_provider_profile('xratu-serve'))
        result = resolve_runtime_provider(requested='xratu', target_model='xratu')
        self.assertEqual((result['provider'], result['source']), ('xratu', 'process'))
        self.assertTrue(PROFILE.supports_streaming)
        self.assertIn('xratu', PROFILE.fetch_models())
        self.assertTrue(PROFILE.setup_status()['logged_in'])

    def test_existing_provider_profiles_are_unchanged(self):
        from providers import list_providers
        from hermes_constants import reset_hermes_home_override
        def profiles():
            return {p.name: (p.base_url, p.auth_type, p.api_mode, p.supports_streaming) for p in list_providers()}
        installed = profiles()
        xratu_names = {'xratu', 'xratu-native', 'xratu-codex', 'xratu-claude', 'xratu-opencode', 'xratu-antigravity'}
        self.assertEqual(set(installed) & xratu_names, xratu_names)
        with tempfile.TemporaryDirectory() as empty_home:
            token = set_hermes_home_override(empty_home)
            try:
                baseline = profiles()
                if PROFILE.__class__.__module__ == 'xratu_hermes':
                    # Entry points are cached process-wide. Other profiles must
                    # neither offer Xratu provider rows nor start its bridge.
                    self.assertFalse(any(get_provider_profile(name).listed() for name in xratu_names))
                    with self.assertRaisesRegex(RuntimeError, 'not enabled'):
                        CLIENT.load_settings()
                else:
                    self.assertTrue(xratu_names.isdisjoint(baseline))
            finally:
                reset_hermes_home_override(token)
        self.assertEqual({name: row for name, row in installed.items() if name not in xratu_names},
                         {name: row for name, row in baseline.items() if name not in xratu_names})

    def test_token_resolution_uses_the_bound_hermes_profile(self):
        from agent.secret_scope import set_secret_scope, reset_secret_scope
        from hermes_constants import get_hermes_home
        token = set_secret_scope({'XRATU_TOKEN': 'profile-owned-test-token'}, profile_home=str(get_hermes_home()))
        try:
            with patch.dict(os.environ, {'XRATU_TOKEN': 'wrong-ambient-token'}):
                self.assertEqual(CLIENT.load_settings().options['token'], 'profile-owned-test-token')
        finally:
            reset_secret_scope(token)

    def test_response_usage_and_persian_unicode(self):
        result = self.ask()
        self.assertEqual(result.choices[0].message.content, 'fixture:HELLO — سلام')
        self.assertEqual(result.usage.prompt_tokens, 17)
        self.assertEqual(result.usage.completion_tokens, 9)

    def test_native_download_manager_is_available_and_honors_direct_route(self):
        response=self.ask('TEST:DOWNLOAD',tools=TOOLS)
        if state(response)['outcome']=='needs_approval':
            approval=re.search(r'xratu:approve ([^`]+)',response.choices[0].message.content)[1]
            history=[{'role':'user','content':'TEST:DOWNLOAD'},assistant(response)]
            response=self.ask('xratu:approve '+approval,history,tools=TOOLS)
        self.assertIn('completed',response.choices[0].message.content)
        self.assertIn('direct',response.choices[0].message.content)
        self.assertEqual(Path(os.environ['XRATU_TEST_PROJECT'],'downloads/plugin-download.txt').read_text(),'downloaded through Xratu')

    def test_native_proxy_status_is_available(self):
        response=self.ask('TEST:PROXY',tools=TOOLS)
        self.assertIn('threadRoute',response.choices[0].message.content)
        self.assertNotIn('not available',response.choices[0].message.content)

    def test_native_project_skill_is_loaded(self):
        response=self.ask('TEST:SKILL',tools=TOOLS)
        self.assertIn('fixture-skill-instructions',response.choices[0].message.content)

    def test_native_configured_mcp_server_is_callable(self):
        response=self.ask('TEST:MCP',tools=TOOLS)
        self.assertIn('fixture-mcp-greeting',response.choices[0].message.content)

    @unittest.skipUnless(hasattr(os,'pidfd_open'),'Linux pidfd required for detached server cleanup')
    def test_missing_server_is_started_once_in_background_and_reused(self):
        with tempfile.TemporaryDirectory() as home:
            settings=CLIENT.load_settings()
            changed=replace(settings,options={**settings.options,'dataDir':home})
            try:
                with patch.object(CLIENT,'load_settings',return_value=changed):
                    first=CLIENT.inspect_server(ensure=True)
                    pid=json.loads(Path(home,'runtime-state.json').read_text())['pid']
                    descriptor=os.pidfd_open(pid)
                    second=CLIENT.inspect_server(ensure=True)
                    self.assertIn('Connected',first['detail'])
                    self.assertIn('Connected',second['detail'])
                    self.assertEqual(pid,json.loads(Path(home,'runtime-state.json').read_text())['pid'])
            finally:
                if 'descriptor' in locals():
                    try:
                        if not select.select([descriptor],[],[],0)[0]:
                            signal.pidfd_send_signal(descriptor, signal.SIGTERM)
                        self.assertTrue(select.select([descriptor],[],[],10)[0])
                    finally:
                        os.close(descriptor)

    def test_saved_connection_picker_id_resolves_and_runs(self):
        from hermes_cli.runtime_provider import resolve_runtime_provider
        model = next(value for value in PROFILE.fetch_models() if value.startswith('connection/'))
        runtime = resolve_runtime_provider(requested='xratu', target_model=model)
        self.assertEqual(runtime['provider'], 'xratu')
        result = self.client.create(model=model, messages=[{'role':'user','content':'TEST:CONNECTION'}])
        self.assertEqual(result.choices[0].message.content, 'fixture:CONNECTION — سلام')

    def test_native_engine_profile_rejects_connection_override(self):
        model = next(value for value in PROFILE.fetch_models() if value.startswith('connection/'))
        native = get_provider_profile('xratu-codex').create_client()
        try:
            with self.assertRaisesRegex(Exception, 'Connection-qualified models require the Xratu native provider'):
                native.create(model=model, messages=[{'role': 'user', 'content': 'TEST:CONFLICT'}])
        finally:
            native.close()

    def test_native_thread_survives_new_client_without_replaying_the_history(self):
        first = self.ask('TEST:FIRST')
        history = [{'role': 'user', 'content': 'TEST:FIRST'}, assistant(first)]
        self.client.close()
        self.client = PROFILE.create_client()
        second = self.ask('TEST:SECOND', history)
        self.assertEqual(state(first)['sessionId'], state(second)['sessionId'])
        self.assertNotEqual(state(first)['runId'], state(second)['runId'])
        self.assertEqual(second.choices[0].message.content, 'fixture:SECOND — سلام')

    def test_rewritten_history_and_changed_model_start_new_threads(self):
        first = self.ask('TEST:FIRST')
        changed = [{'role': 'user', 'content': 'rewritten'}, assistant(first)]
        second = self.ask('TEST:SECOND', changed)
        self.assertNotEqual(state(first)['sessionId'], state(second)['sessionId'])
        history = [{'role': 'user', 'content': 'TEST:FIRST'}, assistant(first)]
        third = self.client.create(model='fixture-model', messages=[*history, {'role': 'user', 'content': 'TEST:THIRD'}])
        self.assertNotEqual(state(first)['sessionId'], state(third)['sessionId'])

    def test_discovering_another_hermes_tool_keeps_the_native_thread(self):
        first = self.ask('TEST:FIRST', tools=TOOLS)
        history = [{'role': 'user', 'content': 'TEST:FIRST'}, assistant(first)]
        extra = {'type':'function', 'function':{'name':'another_tool', 'parameters':{'type':'object'}}}
        second = self.ask('TEST:SECOND', history, tools=[*TOOLS, extra])
        self.assertEqual(state(first)['sessionId'], state(second)['sessionId'])

    def test_streams_incrementally_and_preserves_native_replay(self):
        stream = self.ask('TEST:STREAM', stream=True)
        first = next(stream)
        Path(os.environ['XRATU_TEST_ROOT'], 'release-stream').touch()
        chunks = [first, *stream]
        content = [c.choices[0].delta.content for c in chunks if getattr(c.choices[0].delta, 'content', None)]
        self.assertGreaterEqual(len(content), 2)
        self.assertEqual(''.join(content), 'fixture:STREAM — سلام')
        self.assertEqual(chunks[-1].choices[0].finish_reason, 'stop')
        self.assertEqual(chunks[-1].choices[0].delta.reasoning_details[0]['type'], 'xratu.native_assistant')

    def test_hermes_tool_calls_are_hidden_from_stream_and_returned_as_tool_calls(self):
        chunks = list(self.ask('TEST:BRIDGE', tools=TOOLS, stream=True))
        text = ''.join(getattr(c.choices[0].delta, 'content', '') for c in chunks)
        self.assertNotIn('hermes_tool_call', text)
        delta = chunks[-1].choices[0].delta
        self.assertEqual(delta.tool_calls[0].function.name, 'fixture_echo')
        self.assertEqual(json.loads(delta.tool_calls[0].function.arguments)['text'], 'echo from Hermes')

    def test_hermes_tool_result_continues_the_native_thread(self):
        first = self.ask('TEST:BRIDGE', tools=TOOLS)
        call = first.choices[0].message.tool_calls[0]
        history = [{'role': 'user', 'content': 'TEST:BRIDGE'}, assistant(first),
                   {'role': 'tool', 'tool_call_id': call.id, 'content': 'TEST:TOOL_RESULT'}]
        second = self.client.create(model='xratu', messages=history, tools=TOOLS)
        self.assertEqual(state(first)['sessionId'], state(second)['sessionId'])
        self.assertEqual(second.choices[0].message.content, 'fixture:TOOL_RESULT — سلام')

    def test_native_approval_requires_the_exact_id_and_resumes_once(self):
        first = self.ask('TEST:APPROVAL', tools=TOOLS)
        self.assertEqual(state(first)['outcome'], 'needs_approval')
        self.assertEqual(Path(os.environ['XRATU_TEST_PROJECT'], 'fixture.txt').read_text(), 'original\n')
        history = [{'role': 'user', 'content': 'TEST:APPROVAL'}, assistant(first)]
        approval_id = re.search(r'xratu:approve ([^`]+)', first.choices[0].message.content)[1]
        with self.assertRaisesRegex(RuntimeError, 'Stale Xratu approval'):
            self.ask('xratu:approve stale-id', history, tools=TOOLS)
        second = self.ask('xratu:approve ' + approval_id, history, tools=TOOLS)
        self.assertEqual(state(second)['outcome'], 'completed')
        self.assertEqual(Path(os.environ['XRATU_TEST_PROJECT'], 'fixture.txt').read_text(), 'changed by Xratu\n')
        self.assertEqual(state(first)['sessionId'], state(second)['sessionId'])

    def test_native_secret_guard_for_external_runs_is_preserved(self):
        first = self.ask('TEST:SECRET', tools=TOOLS)
        self.assertEqual(state(first)['outcome'], 'completed')

    def test_native_question_is_answered_on_its_original_run(self):
        first = self.ask('TEST:QUESTION', tools=TOOLS)
        self.assertEqual(state(first)['outcome'], 'needs_answer')
        text = first.choices[0].message.content
        batch_id = re.search(r'xratu:answer ([^ ]+)', text)[1]
        question_id = re.search(r'- ([^:]+): Choose a color', text)[1]
        history = [{'role': 'user', 'content': 'TEST:QUESTION'}, assistant(first)]
        second = self.ask('xratu:answer ' + batch_id + ' ' + json.dumps({question_id: ['Blue']}), history, tools=TOOLS)
        self.assertEqual(state(second)['outcome'], 'completed')
        self.assertEqual(state(first)['runId'], state(second)['runId'])

    def test_native_approval_can_be_denied_without_changing_the_file(self):
        file = Path(os.environ['XRATU_TEST_PROJECT'], 'fixture.txt')
        before = file.read_text()
        first = self.ask('TEST:APPROVAL', tools=TOOLS)
        approval_id = re.search(r'xratu:approve ([^`]+)', first.choices[0].message.content)[1]
        history = [{'role': 'user', 'content': 'TEST:APPROVAL'}, assistant(first)]
        second = self.ask('xratu:deny ' + approval_id, history, tools=TOOLS)
        self.assertEqual(state(second)['outcome'], 'completed')
        self.assertEqual(file.read_text(), before)

    def test_server_connection_errors_surface_without_replaying_work(self):
        settings = CLIENT.load_settings()
        changed = replace(settings, options={**settings.options, 'url': 'http://127.0.0.1:1'})
        with patch.object(CLIENT, 'load_settings', return_value=changed):
            with self.assertRaisesRegex(RuntimeError, 'Could not connect|fetch failed|bad port'):
                self.ask()

    def test_agent_errors_disable_automatic_retries_and_fallback(self):
        from agent.error_classifier import classify_api_error
        verdict = classify_api_error(RuntimeError('connection reset after start'), provider='xratu')
        self.assertFalse(verdict.retryable)
        self.assertFalse(verdict.should_fallback)
        before_start = classify_api_error(CLIENT.XratuError('server unavailable', prestart=True), provider='xratu')
        self.assertTrue(before_start.should_fallback)

    def test_explicit_cancellation_of_a_paused_run_returns_a_clean_completion(self):
        first = self.ask('TEST:QUESTION', tools=TOOLS)
        history = [{'role': 'user', 'content': 'TEST:QUESTION'}, assistant(first)]
        second = self.ask('xratu:cancel', history, tools=TOOLS)
        self.assertEqual(second.choices[0].message.content, 'Xratu run stopped.')

    def test_independent_concurrent_requests_have_distinct_sessions(self):
        with concurrent.futures.ThreadPoolExecutor(2) as pool:
            results = list(pool.map(lambda value: self.ask(value), ['TEST:CONCURRENT_A', 'TEST:CONCURRENT_B']))
        self.assertNotEqual(state(results[0])['sessionId'], state(results[1])['sessionId'])

    def test_cancellation_stops_the_remote_run_and_reaps_the_helper(self):
        stream = self.ask('TEST:SLOW', stream=True)
        self.assertTrue(next(stream).choices[0].delta.content)
        start = time.monotonic()
        self.client.cancel()
        with self.assertRaisesRegex(RuntimeError, 'cancel'):
            list(stream)
        self.assertLess(time.monotonic() - start, 8)
        self.assertFalse(self.client.requests)

    def test_attachments_fail_explicitly(self):
        with self.assertRaisesRegex(ValueError, 'text only'):
            self.client.create(model='xratu', messages=[{'role': 'user', 'content': [{'type': 'image_url', 'image_url': {'url': 'https://example.com/image.png'}}]}])

    def test_controls_cannot_be_used_without_a_matching_paused_run(self):
        with self.assertRaisesRegex(ValueError, 'matching paused'):
            self.ask('xratu:approve anything')

    def test_closed_client_cannot_start_more_work(self):
        self.client.close()
        with self.assertRaisesRegex(RuntimeError, 'closed'):
            self.ask()

    def test_timeout_stops_owned_work(self):
        with self.assertRaisesRegex(RuntimeError, 'timed out'):
            self.ask('TEST:SLOW', timeout=1)
        self.assertFalse(self.client.requests)
        self.assertEqual(self.ask('TEST:AFTER_TIMEOUT').choices[0].message.content, 'fixture:AFTER_TIMEOUT — سلام')

    def test_closing_a_partial_stream_reaps_only_that_request(self):
        stream = self.ask('TEST:SLOW', stream=True)
        next(stream)
        stream.close()
        self.assertFalse(self.client.requests)
        self.assertEqual(self.ask('TEST:AFTER_CLOSE').choices[0].message.content, 'fixture:AFTER_CLOSE — سلام')

    def test_hermes_agent_runs_through_the_real_custom_client_and_stream_parser(self):
        from run_agent import AIAgent
        seen = []
        agent = AIAgent(provider='xratu', model='xratu', api_key='xratu', base_url=PROFILE.base_url,
                        enabled_toolsets=[], quiet_mode=True, skip_context_files=True, skip_memory=True,
                        save_trajectories=False, stream_delta_callback=lambda text, **_: seen.append(text))
        try:
            result = agent.run_conversation('TEST:AGENT')
            self.assertEqual(result['final_response'], 'fixture:AGENT — سلام')
            self.assertTrue(seen)
            second = agent.run_conversation('TEST:AGENT_SECOND', conversation_history=result['messages'])
            first_state = next(m for m in reversed(result['messages']) if m.get('reasoning_details'))['reasoning_details'][0]['data']
            second_state = next(m for m in reversed(second['messages']) if m.get('reasoning_details'))['reasoning_details'][0]['data']
            self.assertEqual(first_state['sessionId'], second_state['sessionId'])
            self.assertEqual(second['final_response'], 'fixture:AGENT_SECOND — سلام')
        finally:
            agent.close()

    def test_hermes_reasoning_effort_reaches_the_xratu_runtime(self):
        from run_agent import AIAgent
        observed=[]
        original=CLIENT.Request.events
        def events(request):
            if request.request['action']=='run': observed.append(request.request['options'].get('thinkingLevel'))
            yield from original(request)
        agent=AIAgent(provider='xratu',model='xratu',api_key='xratu',base_url=PROFILE.base_url,
                      reasoning_config={'enabled':True,'effort':'high'},enabled_toolsets=[],quiet_mode=True,
                      skip_context_files=True,skip_memory=True,save_trajectories=False)
        try:
            with patch.object(CLIENT.Request,'events',events):
                result=agent.run_conversation('TEST:REASONING')
            self.assertEqual(result['final_response'],'fixture:REASONING — سلام')
            self.assertIn('high',observed)
        finally:
            agent.close()

    def test_hermes_executes_its_own_tool_and_keeps_the_tool_result_in_history(self):
        from run_agent import AIAgent
        agent = AIAgent(provider='xratu', model='xratu', api_key='xratu', base_url=PROFILE.base_url,
                        enabled_toolsets=['file'], quiet_mode=True, skip_context_files=True,
                        skip_memory=True, save_trajectories=False, max_iterations=3)
        try:
            result = agent.run_conversation('TEST:CORE_TOOL')
            self.assertEqual(result['final_response'], 'fixture:CORE_TOOL_RESULT')
            self.assertTrue(any(m['role'] == 'tool' and 'original' in m['content'] for m in result['messages']))
            states = [m['reasoning_details'][0]['data'] for m in result['messages'] if m.get('reasoning_details')]
            self.assertEqual(len(states), 2)
            self.assertEqual(states[0]['sessionId'], states[1]['sessionId'])
        finally:
            agent.close()


class ProtocolTests(unittest.TestCase):
    def test_every_split_of_tool_delimiters_is_filtered(self):
        for size in range(1, 100):
            bridge = PROTOCOL.ToolBridge(TOOLS)
            raw = 'before' + bridge.open + '{"name":"fixture_echo","arguments":{"text":"سلام"}}' + bridge.close + 'after'
            visible = ''.join(bridge.feed(raw[i:i + size]) for i in range(0, len(raw), size)) + bridge.buffer
            self.assertEqual(visible, 'beforeafter')
            text, calls = bridge.finish(raw)
            self.assertEqual(text, 'beforeafter')
            self.assertEqual(calls[0]['function']['name'], 'fixture_echo')

    def test_unknown_tools_and_unfinished_calls_are_rejected(self):
        bridge = PROTOCOL.ToolBridge(TOOLS)
        with self.assertRaisesRegex(ValueError, 'unavailable'):
            bridge.finish(bridge.open + '{"name":"shell","arguments":{}}' + bridge.close)
        with self.assertRaisesRegex(ValueError, 'incomplete'):
            bridge.finish(bridge.open + '{}')

    def test_tool_argument_delimiters_are_literal_at_every_split(self):
        for size in range(1, 100):
            bridge = PROTOCOL.ToolBridge(TOOLS)
            argument = 'literal </hermes_tool_call> and ' + bridge.open
            raw = 'before' + bridge.open + json.dumps({'name':'fixture_echo','arguments':{'text':argument}}) + bridge.close + 'after'
            visible = ''.join(bridge.feed(raw[i:i+size]) for i in range(0,len(raw),size)) + bridge.buffer
            self.assertEqual(visible, 'beforeafter')
            text, calls = bridge.finish(raw)
            self.assertEqual(text, 'beforeafter')
            self.assertEqual(json.loads(calls[0]['function']['arguments'])['text'], argument)

    def test_control_answers_are_validated(self):
        result = PROTOCOL.parse_control([{'role': 'user', 'content': 'xratu:answer q1 {"color":["Blue"]}'}])
        self.assertEqual(result['answers'], {'color': ['Blue']})
        for text in ['xratu:approve', 'xratu:answer q1 null', 'xratu:cancel extra']:
            with self.assertRaises(ValueError):
                PROTOCOL.parse_control([{'role': 'user', 'content': text}])


class AsyncTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        from agent.auxiliary_client import _to_async_client
        self.sync_client = PROFILE.create_client()
        self.client, model = _to_async_client(self.sync_client, 'xratu')
        self.assertEqual(model, 'xratu')

    async def asyncTearDown(self):
        await self.client.close()

    async def test_close_overlapping_next_cancels_then_closes_on_worker(self):
        import threading
        module = importlib.import_module(PROFILE.__class__.__module__ + '.async_client')
        release = threading.Event()
        loop = asyncio.get_running_loop()
        loop.set_default_executor(module.ThreadPoolExecutor(max_workers=1))
        entered = asyncio.Event()
        reaped = threading.Event()
        def generate():
            try:
                loop.call_soon_threadsafe(entered.set)
                release.wait(5)
                yield 'done'
            finally:
                reaped.set()
        call = module.Call()
        call.ready(type('Pending', (), {'cancel': lambda self: release.set()})())
        stream = module.Stream(generate(), call)
        pending = asyncio.create_task(stream.__anext__())
        await asyncio.wait_for(entered.wait(), 1)
        await asyncio.wait_for(stream.aclose(), 1)
        await pending
        self.assertTrue(reaped.is_set())

    async def test_async_auxiliary_completion_and_stream(self):
        from agent.auxiliary_client import _relay_async_completion
        result = await _relay_async_completion(self.client, {'model':'xratu', 'messages':[{'role':'user','content':'TEST:ASYNC'}]}, provider='xratu')
        self.assertEqual(result.choices[0].message.content, 'fixture:ASYNC — سلام')
        stream = await self.client.chat.completions.create(model='xratu', messages=[{'role':'user','content':'TEST:ASYNC_STREAM'}], stream=True)
        parts = []
        async for chunk in stream:
            parts.append(getattr(chunk.choices[0].delta, 'content', ''))
        self.assertEqual(''.join(parts), 'fixture:ASYNC_STREAM — سلام')

    async def test_async_stream_cancellation_does_not_block_the_event_loop(self):
        stream = await self.client.chat.completions.create(model='xratu', messages=[{'role':'user','content':'TEST:SLOW'}], stream=True)
        await stream.__anext__()
        pending = asyncio.create_task(stream.__anext__())
        await asyncio.sleep(0.05)
        start = time.monotonic()
        pending.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await pending
        await stream.aclose()
        self.assertLess(time.monotonic() - start, 8)
        self.assertFalse(self.sync_client.requests)
