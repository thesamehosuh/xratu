"""Each phase runs under a new real Hermes process with the fixture's home."""
import os
from pathlib import Path
import unittest

from hermes_constants import get_hermes_home
from hermes_cli.plugins import get_plugin_command_handler, get_plugin_manager
from hermes_cli.plugins_cmd import _discover_all_plugins
from providers import get_provider_profile


class CatalogLifecycle(unittest.TestCase):
    def test_one_plugin_owns_provider_and_controls(self):
        home = get_hermes_home()
        self.assertEqual(home, Path(os.environ['XRATU_HERMES_TEST_HOME']))
        state = os.environ['XRATU_CATALOG_STATE']
        installed = state != 'removed'
        enabled = state == 'enabled'
        names = [entry[5] for entry in _discover_all_plugins() if 'xratu' in entry[5]]
        self.assertEqual(names, ['xratu'] if installed else [])
        self.assertEqual((home / 'plugins/xratu/plugin.yaml').is_file(), installed)
        self.assertFalse((home / 'plugins/xratu-controls').exists())
        self.assertFalse((home / 'plugins/model-providers/xratu').exists())
        # `hermes model` must work before the general plugin manager starts.
        self.assertEqual(get_provider_profile('xratu') is not None, enabled)
        get_plugin_manager().discover_and_load()
        self.assertEqual(get_plugin_command_handler('proxy') is not None, enabled)
