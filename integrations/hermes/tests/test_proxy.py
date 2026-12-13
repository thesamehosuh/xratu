import concurrent.futures
import asyncio
from datetime import datetime
import importlib
import uuid
import unittest
from unittest.mock import patch

from hermes_cli.plugins import PluginContext, get_plugin_manager, get_plugin_command_handler
from hermes_cli.plugin_command_dispatch import invoke_plugin_command
from hermes_cli.middleware import apply_llm_request_middleware
from test_provider import PROFILE, CLIENT, TOOLS, assistant, state

PROXY = importlib.import_module(PROFILE.__class__.__module__ + '.proxy')


class ProxyCommandTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        get_plugin_manager().discover_and_load()
        cls.handler = staticmethod(get_plugin_command_handler('proxy'))
        assert cls.handler is not None, 'Hermes did not discover the slash-command companion'

    def setUp(self):
        self.sid = str(uuid.uuid4())
        self.key = 'chat:' + str(uuid.uuid4())
        self.client = PROFILE.create_client()

    def tearDown(self):
        self.client.close()

    def command(self, args='', platform='telegram', sid=None, key=None):
        return invoke_plugin_command(self.handler, args, session_id=self.sid if sid is None else sid,
            session_key=self.key if key is None else key, platform=platform, source=None)

    def request(self, messages, sid=None):
        return apply_llm_request_middleware({'model': 'xratu', 'messages': messages, 'tools': TOOLS},
            provider='xratu', session_id=sid or self.sid).payload

    def ask(self, messages=None, sid=None):
        return self.client.create(**self.request(messages or [{'role':'user','content':'TEST:HELLO'}], sid))

    def test_registered_command_uses_the_same_picker_on_telegram_discord_and_cli(self):
        for platform in ('telegram', 'discord', 'slack', 'cli', 'desktop', 'tui'):
            self.command('on')
            with self.subTest(platform=platform), patch.object(PluginContext, 'ask_choice', return_value='off') as choose:
                result = self.command(platform=platform)
            self.assertIn('for this chat', result)
            self.assertEqual([o['label'] for o in choose.call_args.args[1]], ['Turn off', 'Choose node', 'Close'])
            self.assertEqual(PROXY.store().get('route.' + PROXY.scope_key(self.sid)), 'direct')

    def test_native_menu_priority_keeps_proxy_visible_below_the_publication_cap(self):
        from hermes_cli.commands_platforms import telegram_menu_commands
        priority = {'max_commands': 60, 'priority': ['proxy'], 'priority_mode': 'prepend'}
        with patch('hermes_cli.commands_platforms._telegram_command_menu_config', return_value=priority):
            menu, _ = telegram_menu_commands(max_commands=60)
        names = [name for name, _ in menu]
        self.assertIn('proxy', names)
        self.assertIn('model', names)
        self.assertLessEqual(len(names), 60)

    def test_real_thread_route_changes_without_resetting_replay_and_other_chats_are_isolated(self):
        self.command('direct')
        first = self.ask()
        first_id = state(first)['sessionId']
        self.assertIn('Proxy off', self.command('status'))
        another = str(uuid.uuid4())
        self.assertIn('Proxy off', self.command('status', sid=another))
        self.command('inherit', platform='discord')
        second = self.ask([{'role':'user','content':'TEST:HELLO'}, assistant(first), {'role':'user','content':'TEST:FOLLOWUP'}])
        self.assertEqual(state(second)['sessionId'], first_id)
        self.assertIn('Proxy on', self.command('status'))

    def test_native_node_picker_paginates_and_sets_only_the_calling_thread(self):
        self.ask()
        pages=[]
        def choose(question, choices):
            pages.append(choices)
            if len(pages)==1:
                return 'next'
            return next(c['value'] for c in choices if c['value'].startswith('node:'))
        with patch.object(PluginContext, 'ask_choice', side_effect=choose):
            result=self.command('nodes')
        self.assertEqual(len(pages), 2)
        route=PROXY.store().get('route.'+PROXY.scope_key(self.sid))
        self.assertTrue(route.startswith('node:'))
        self.assertNotIn(route,self.command('status'))
        self.assertIn('Fixture',result)
        self.assertIn('for this chat',result)
        self.assertIn('Proxy off', self.command('status',sid=str(uuid.uuid4())))
        self.assertNotIn('fixture-password', self.command('list'))

    def test_cancel_invalid_input_and_unknown_nodes_do_not_change_selection(self):
        self.command('direct')
        with patch.object(PluginContext,'ask_choice',return_value=None):
            self.assertIn('/proxy',self.command())
        for args in ('node missing-node', 'node', 'list 0', 'list oops', 'direct extra', '"'):
            self.command(args)
            self.assertEqual(PROXY.store().get('route.'+PROXY.scope_key(self.sid)),'direct')
        self.assertIn('No enabled node',self.command('node missing-node'))

    def test_a_choice_before_the_first_message_is_adopted_once_and_new_sessions_reset(self):
        self.command('direct',sid='')
        scope=PROFILE.proxy_scope(self.sid,self.key)
        self.assertEqual(PROXY.store().get('route.'+scope),'direct')
        fresh=PROFILE.proxy_scope(str(uuid.uuid4()),self.key)
        self.assertIsNone(PROXY.store().get('route.'+fresh))

    def test_missing_session_identity_never_sets_a_global_route(self):
        self.assertIn('No changes made',self.command('direct',sid='',key=''))

    def test_on_off_defaults_to_off_and_survives_followup_turns(self):
        self.assertIn('Proxy off',self.command('status'))
        first=self.ask()
        self.assertIn('Proxy on',self.command('on'))
        self.assertIn('Proxy on',self.command('status'))
        self.assertIn('Proxy off',self.command('off',platform='discord'))
        second=self.ask([{'role':'user','content':'TEST:HELLO'},assistant(first),{'role':'user','content':'TEST:AFTER_OFF'}])
        self.assertEqual(state(first)['sessionId'],state(second)['sessionId'])
        self.assertIn('Proxy off',self.command('status'))

    def test_middleware_keeps_other_providers_and_input_messages_unchanged(self):
        request={'model':'other','messages':[{'role':'user','content':'Hello'}]}
        for provider in ('openai-codex','anthropic','openrouter'):
            self.assertEqual(apply_llm_request_middleware(request,provider=provider,session_id=self.sid).payload,request)
        self.assertEqual(request['messages'][0]['content'],'Hello')

    def test_concurrent_chat_preferences_do_not_cross(self):
        ids=[str(uuid.uuid4()) for _ in range(6)]
        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
            results=list(pool.map(lambda row:self.command(row[1],sid=row[0]),zip(ids,['direct','auto']*3)))
        self.assertTrue(all('for this chat' in result for result in results))
        self.assertEqual([PROXY.store().get('route.'+PROXY.scope_key(sid)) for sid in ids],['direct','auto']*3)

    def test_auxiliary_plan_call_does_not_replace_the_conversation_target(self):
        self.command('direct')
        first=self.ask()
        scope=PROXY.scope_key(self.sid)
        target=PROXY.store().get('target.'+scope)
        auxiliary=self.client.create(model='xratu',messages=[{'role':'user','content':'TEST:TITLE'}],xratu_proxy_scope=scope)
        self.assertNotEqual(state(first)['sessionId'],state(auxiliary)['sessionId'])
        self.assertEqual(PROXY.store().get('target.'+scope),target)

    def test_background_review_keeps_the_parent_resumable_and_its_proxy_target(self):
        first = self.ask()
        history = [{'role': 'user', 'content': 'TEST:HELLO'}, assistant(first)]
        key = 'target.' + PROXY.scope_key(self.sid)
        target = PROXY.store().get(key)
        review = self.ask([*history, {'role': 'user', 'content':
            'Review the conversation above and update the skill library. Be ACTIVE — TEST:REVIEW'}])
        self.assertNotEqual(state(first)['sessionId'], state(review)['sessionId'])
        self.assertEqual(PROXY.store().get(key), target)
        second = self.ask([*history, {'role': 'user', 'content': 'TEST:FOLLOWUP'}])
        self.assertEqual(state(first)['sessionId'], state(second)['sessionId'])

    def test_gateway_dispatch_delivers_picker_and_accepts_a_tap_on_each_transport(self):
        from gateway.config import GatewayConfig, Platform, PlatformConfig
        from gateway.platforms.base import SendResult
        from gateway.platforms.event import MessageEvent, MessageType
        from gateway.run import GatewayRunner
        from gateway.session import SessionEntry, SessionSource
        from tools.clarify_gateway import resolve_gateway_clarify

        async def run(platform):
            self.command('on')
            calls=[]
            class Transport:
                async def send_clarify(self, **kwargs):
                    calls.append(kwargs)
                    self_test.assertIn('Turn off',kwargs['choices'])
                    self_test.assertTrue(resolve_gateway_clarify(kwargs['clarify_id'],'Turn off'))
                    return SendResult(success=True,message_id='fixture-card')
            runner=object.__new__(GatewayRunner)
            runner.config=GatewayConfig(platforms={platform:PlatformConfig(enabled=True,token='fixture')})
            runner.adapters={platform:Transport()}
            runner._delivery_adapter_for=lambda source:runner.adapters[source.platform]
            runner._thread_metadata_for_source=lambda source:None
            source=SessionSource(platform=platform,chat_id='fixture-chat',chat_type='dm',user_id='fixture-user')
            key=runner._session_key_for_source(source)
            entry=SessionEntry(session_key=key,session_id=self.sid,created_at=datetime.now(),
                               updated_at=datetime.now(),platform=platform,chat_type='dm')
            try:
                reply=await asyncio.wait_for(runner._hm_run_plugin_handler(self.handler,
                    MessageEvent(text='/proxy',message_type=MessageType.TEXT,source=source,message_id='fixture-message'),source,session_entry=entry),15)
                self.assertIn('for this chat',reply)
                self.assertEqual(calls[0]['chat_id'],'fixture-chat')
                self.assertEqual(calls[0]['session_key'],key)
                self.assertEqual(PROXY.store().get('route.'+PROXY.scope_key(self.sid)),'direct')
            finally:
                runner._shutdown_executor(drain_timeout=2)
        self_test=self
        for platform in (Platform.TELEGRAM,Platform.DISCORD,Platform.SLACK):
            with self.subTest(platform=platform):
                asyncio.run(run(platform))

    def test_nodes_with_duplicate_names_select_the_clicked_stable_id(self):
        from hermes_cli.plugin_choices import bind_asker
        settings=CLIENT.load_settings()
        request=CLIENT.Request(settings,{'action':'proxy','options':settings.options,'timeoutMs':30000})
        nodes=next(e for e in request.events() if e['type']=='result')['nodes']
        duplicates=[n for n in nodes if n['name']=='Duplicate name']
        self.assertEqual(len(duplicates),2)
        def click(_question,labels):
            if 'Choose node' in labels:
                return 'Choose node'
            matches=[text for text in labels if 'Duplicate name' in text]
            self.assertEqual(len(matches),2)
            self.assertNotEqual(matches[0],matches[1])
            return matches[1]
        with bind_asker(click):
            result=self.command()
        self.assertIn('for this chat',result)
        self.assertEqual(PROXY.store().get('route.'+PROXY.scope_key(self.sid)),'node:'+duplicates[1]['id'])


    def test_list_numbers_and_toggle_restore_the_saved_selection(self):
        self.assertIn('/proxy list', self.command('2'))
        listing = self.command('list 2')
        self.assertIn('6. ', listing)
        self.assertNotIn('node:', listing)
        name = listing.splitlines()[1].split('. ', 1)[1]
        self.assertIn(name, self.command('6'))
        self.assertIn('Proxy off', self.command('off'))
        self.assertIn(name, self.command('status'))
        self.assertIn(name, self.command('on'))
        self.assertIn('Fixture 4', self.command('use Fixture 4'))
        self.assertIn('Fixture 4', self.command('on'))

    def test_back_and_close_preserve_route(self):
        self.command('use Fixture 7')
        with patch.object(PluginContext, 'ask_choice', side_effect=['nodes', 'next', 'previous', 'back', 'close']):
            self.assertIn('No changes', self.command())
        self.assertIn('Fixture 7', self.command('status'))

    def test_persian_labels(self):
        i18n = importlib.import_module(PROFILE.__class__.__module__ + '.proxy_i18n')
        with patch.object(i18n, 'get_secret', return_value='fa-IR'), patch.object(PluginContext, 'ask_choice', return_value='close') as choose:
            self.assertIn('چیزی عوض نشد', self.command())
            self.assertEqual([o['label'] for o in choose.call_args.args[1]], ['روشن کن', 'انتخاب نود', 'بستن'])
