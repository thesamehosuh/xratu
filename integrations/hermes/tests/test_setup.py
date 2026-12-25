import importlib
import unittest
from unittest.mock import patch

from hermes_cli.config import read_user_config_raw, atomic_config_replace, get_config_path, load_config
from test_provider import PROFILE, CLIENT

SETUP=importlib.import_module(PROFILE.__class__.__module__+'.setup')


class SetupTests(unittest.TestCase):
    def setUp(self):
        self.before=read_user_config_raw()

    def tearDown(self):
        atomic_config_replace(get_config_path(),self.before)

    def catalogs(self, engine='xratu'):
        return [{'engines':[{'id':engine,'label':engine,'available':True}]},
                {'providers':[{'id':'fixture-provider','label':'Fixture provider'},{'id':'another-provider','label':'Another provider'}]},
                {'models':[{'id':'fixture-model','reasoningLevels':['low','high']}]}]

    def test_supported_hermes_hook_runs_all_four_steps_and_persists_route(self):
        from hermes_cli.model_setup_flows import _profile_model_setup_flow
        self.assertIs(_profile_model_setup_flow('xratu'),PROFILE.model_setup_flow)
        steps=[]
        picks=iter(['xratu','fixture-provider'])
        def choose(title, rows, current=None):
            steps.append(title)
            return next(picks)
        def model(*args,**kwargs):
            steps.append(kwargs['title'])
            return 'fixture-model'
        def reasoning(efforts,current_effort='',**kwargs):
            steps.append('4/4 — Select reasoning:')
            self.assertEqual(list(efforts),['low','high'])
            return 'high'
        from hermes_cli.main import select_provider_and_model
        with patch('hermes_cli.main._pick_provider',return_value='xratu'), \
             patch('hermes_cli.main_provider_setup._prompt_reasoning_effort_selection',side_effect=reasoning), \
             patch.object(SETUP,'inspect_server',return_value={'detail':'Connected'}), \
             patch.object(SETUP,'catalog',side_effect=self.catalogs()), \
             patch.object(SETUP,'choose',side_effect=choose), \
             patch.object(SETUP,'prompt_model_selection',side_effect=model):
            select_provider_and_model()
        self.assertEqual(steps,['Select Xratu engine:','Select provider:','Select model:','4/4 — Select reasoning:'])
        saved=read_user_config_raw()
        self.assertEqual(saved['model']['provider'],'xratu')
        self.assertEqual(saved['model']['default'],'fixture-model')
        self.assertEqual(saved['xratu']['engine_id'],'xratu')
        self.assertEqual(saved['xratu']['connection_id'],'fixture-provider')
        self.assertEqual(saved['agent']['reasoning_effort'],'high')
        self.assertEqual(PROFILE.setup_reasoning_efforts('fixture-model'),('low','high'))
        self.assertEqual(PROFILE.build_api_kwargs_extras(reasoning_config={'enabled':True,'effort':'high'})[1],{'reasoning_effort':'high'})

    def test_switching_to_cli_engine_clears_the_native_connection(self):
        before=read_user_config_raw()
        before['xratu']['connection_id']='stale-native'
        atomic_config_replace(get_config_path(),before)
        with patch.object(SETUP,'inspect_server',return_value={'detail':'Connected'}), \
             patch.object(SETUP,'catalog',side_effect=self.catalogs('codex')), \
             patch.object(SETUP,'choose',side_effect=['codex','openai']), \
             patch.object(SETUP,'prompt_model_selection',return_value='fixture-model'):
            PROFILE.model_setup_flow(load_config())
        saved=read_user_config_raw()['xratu']
        self.assertEqual(saved['engine_id'],'codex')
        self.assertNotIn('connection_id',saved)
        self.assertNotIn('thinkingLevel',CLIENT.load_settings().options)

    def test_cleanup_failure_keeps_saved_model_in_memory(self):
        config = load_config()
        with (patch.object(SETUP, 'inspect_server', return_value={'detail':'Connected'}),
              patch.object(SETUP, 'catalog', side_effect=self.catalogs()),
              patch.object(SETUP, 'choose', side_effect=['xratu','fixture-provider']),
              patch.object(SETUP, 'prompt_model_selection', return_value='fixture-model'),
              patch.object(SETUP, 'persist_model_selection', side_effect=OSError('cleanup')),
              patch.object(SETUP, 'note_setup_failure') as failure):
            PROFILE.model_setup_flow(config)
        failure.assert_not_called()
        self.assertEqual(config['model']['default'], 'fixture-model')
        self.assertEqual(config['xratu'], read_user_config_raw()['xratu'])

    def test_cancelling_setup_keeps_the_existing_model_and_plugin_settings(self):
        original=get_config_path().read_bytes()
        with patch.object(SETUP,'inspect_server',return_value={'detail':'Connected'}), \
             patch.object(SETUP,'catalog',side_effect=self.catalogs()), \
             patch.object(SETUP,'choose',side_effect=['xratu','fixture-provider']), \
             patch.object(SETUP,'prompt_model_selection',return_value=None):
            PROFILE.model_setup_flow(load_config())
        self.assertEqual(get_config_path().read_bytes(),original)

    def test_failed_config_write_keeps_both_selection_and_oauth_untouched(self):
        original = get_config_path().read_bytes()
        with patch.object(SETUP,'inspect_server',return_value={'detail':'Connected'}), \
             patch.object(SETUP,'catalog',side_effect=self.catalogs()), \
             patch.object(SETUP,'choose',side_effect=['xratu','fixture-provider']), \
             patch.object(SETUP,'prompt_model_selection',return_value='new-model'), \
             patch.object(SETUP,'atomic_config_replace',side_effect=OSError('write failed')), \
             patch.object(SETUP,'persist_model_selection') as persist:
            PROFILE.model_setup_flow(load_config())
        self.assertEqual(get_config_path().read_bytes(), original)
        persist.assert_not_called()

    def test_model_catalog_is_fetched_for_the_selected_native_provider(self):
        result=CLIENT.catalog('xratu')
        self.assertTrue(result['providers'])
        models=CLIENT.catalog('xratu',result['providers'][0]['id'])
        self.assertIn('fixture-model',[row['id'] for row in models['models']])
        self.assertFalse(models.get('warning'))

    def test_single_provider_is_selected_without_a_redundant_picker(self):
        data=self.catalogs('codex')
        data[1]={'providers':[{'id':'codex','label':'Codex'}]}
        with patch.object(SETUP,'inspect_server',return_value={'detail':'Connected'}), \
             patch.object(SETUP,'catalog',side_effect=data), \
             patch.object(SETUP,'choose',return_value='codex') as choose, \
             patch.object(SETUP,'prompt_model_selection',return_value='fixture-model'):
            PROFILE.model_setup_flow(load_config())
        choose.assert_called_once()
        self.assertEqual(read_user_config_raw()['xratu']['model_metadata']['provider'],'codex')
