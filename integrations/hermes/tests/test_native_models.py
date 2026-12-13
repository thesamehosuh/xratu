import importlib
import uuid
import unittest
from unittest.mock import patch

from providers import get_provider_profile
from test_provider import PROFILE, CLIENT, state

MODELS=importlib.import_module(PROFILE.__class__.__module__+'.models')


class NativeModelPickerTests(unittest.TestCase):
    def test_engine_rows_are_real_hermes_providers_with_native_models_and_reasoning(self):
        native=get_provider_profile('xratu-codex')
        self.assertIsNotNone(native)
        self.assertEqual(native.display_name,'Xratu · Codex')
        self.assertIsNone(native.model_setup_flow)
        data={'codex':{'available':True,'models':[{'id':'fixture-model','reasoningLevels':['low','high']}]}}
        with patch.object(MODELS,'index',return_value=data):
            from hermes_cli.models import provider_model_ids
            from hermes_cli.runtime_provider import resolve_runtime_provider
            self.assertEqual(native.fetch_models(),['fixture-model'])
            self.assertIn('fixture-model',provider_model_ids('xratu-codex',force_refresh=True))
            self.assertEqual(native.setup_reasoning_efforts('fixture-model'),('low','high'))
            self.assertEqual(native.supported_reasoning_efforts('fixture-model'),('low','high'))
            self.assertTrue(native.listed())
            route=resolve_runtime_provider(requested='xratu-codex',target_model='fixture-model')
            self.assertEqual((route['provider'],route['source']),('xratu-codex','process'))

    def test_engine_selection_is_bound_to_the_native_provider_not_global_xratu_config(self):
        native=get_provider_profile('xratu-native')
        client=native.create_client()
        settings=CLIENT.load_settings()
        from dataclasses import replace
        wrong=replace(settings,options={**settings.options,'engineId':'codex'})
        try:
            with patch.object(CLIENT,'load_settings',return_value=wrong):
                result=client.create(model='xratu',messages=[{'role':'user','content':'TEST:HELLO'}])
            self.assertEqual(result.choices[0].message.content,'fixture:HELLO — سلام')
            self.assertEqual(state(result)['outcome'],'completed')
        finally:
            client.close()

    def test_unavailable_engines_are_hidden_without_a_custom_surface_command(self):
        native=get_provider_profile('xratu-antigravity')
        with patch.object(MODELS,'index',return_value={'antigravity':{'available':False,'models':[]}}):
            self.assertFalse(native.listed())
            self.assertEqual(native.fetch_models(),[])

    def test_proxy_middleware_recognizes_each_native_engine_provider(self):
        from hermes_cli.plugins import get_plugin_manager
        from hermes_cli.middleware import apply_llm_request_middleware
        get_plugin_manager().discover_and_load()
        for name in ('xratu-native','xratu-codex','xratu-opencode','xratu-claude','xratu-antigravity'):
            request=apply_llm_request_middleware({'model':'fixture-model'},provider=name,session_id=str(uuid.uuid4())).payload
            self.assertIn('xratu_proxy_scope',request)
