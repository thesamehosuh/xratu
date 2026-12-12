"""Hermes model-provider entry point. Discovery performs no I/O."""

from providers import register_provider
from providers.base import ProviderProfile

# A package entry point lives in the process-wide provider registry. The
# Desktop directory loader already confines its registrations to one home.
CATALOG = __package__ == 'xratu_hermes'


def enabled_here():
    if not CATALOG:
        return True
    from hermes_cli.config import load_config_readonly
    from hermes_constants import get_hermes_home
    plugins = load_config_readonly().get('plugins')
    if not isinstance(plugins, dict):
        return False
    enabled, disabled = plugins.get('enabled'), plugins.get('disabled', [])
    return (isinstance(enabled, list) and 'xratu' in enabled
            and isinstance(disabled, list) and 'xratu' not in disabled
            and (get_hermes_home() / 'plugins/xratu/plugin.yaml').is_file())


def classify_error(error, **_):
    # Repeating an agent request can repeat actions already executed by Xratu.
    return {"reason": "unknown", "retryable": False,
            "should_fallback": bool(getattr(error, 'xratu_prestart', False))}


def setup_flow(config, current_model='', args=None):
    from .setup import configure
    return configure(config, current_model, args)


def reasoning_efforts(model):
    from hermes_cli.config import load_config_readonly
    metadata = load_config_readonly().get('xratu',{}).get('model_metadata',{})
    if metadata.get('id') != model:
        return None
    levels = metadata.get('reasoningLevels')
    if levels is not None:
        return tuple(levels)
    return () if metadata.get('supportsReasoning') is False else None


class XratuProfile(ProviderProfile):
    def listed(self):
        if not enabled_here():
            return False
        from .models import engine_for, index
        engine = engine_for(self.name)
        try:
            cached = index(cached_only=True) if engine else None
        except (RuntimeError, ValueError, OSError):
            return engine is None
        return engine is None or cached is None or bool(cached.get(engine,{}).get('available'))

    def supported_reasoning_efforts(self, model):
        from .models import engine_for, levels
        return levels(engine_for(self.name), model)

    def invalidate_catalog_cache(self):
        from .models import clear
        clear()

    def proxy_command(self, raw_args, **context):
        from .proxy import command
        return command(raw_args, **context)

    def proxy_scope(self, session_id, session_key=''):
        from .proxy import bind_pending
        return bind_pending(session_id, session_key)

    def build_api_kwargs_extras(self, *, reasoning_config=None, **context):
        if reasoning_config:
            effort = 'none' if reasoning_config.get('enabled') is False else reasoning_config.get('effort')
            if effort:
                return {}, {'reasoning_effort':effort}
        return {}, {}

    def create_client(self, **kwargs):
        from .client import XratuClient
        from .models import engine_for
        return XratuClient(xratu_engine_id=engine_for(self.name), **kwargs)

    def fetch_models(self, **kwargs):
        from .models import engine_for, rows
        try:
            models = [row['id'] for row in rows(engine_for(self.name))]
            return list(dict.fromkeys([*self.fallback_models, *models]))
        except (RuntimeError, ValueError, OSError):
            return list(self.fallback_models)

    def discover_models(self, **kwargs):
        return [{"id": model, "label": model} for model in self.fetch_models()]

    def setup_status(self, **kwargs):
        from .client import inspect_server
        try:
            result = inspect_server()
            return {"available": True, "logged_in": True, "detail": result["detail"]}
        except (RuntimeError, ValueError, OSError) as exc:
            return {"available": False, "logged_in": False, "detail": str(exc)}


register_provider(XratuProfile(
    name="xratu", aliases=("xratu-serve",), display_name="Xratu",
    description="Xratu agent runtime — Desktop or xratu serve",
    auth_type="external_process", base_url="process://xratu",
    process_command="xratu", process_args=("serve",),
    supports_streaming=True, supports_health_check=False,
    fallback_models=("xratu",), default_aux_model="xratu",
    model_capabilities={"xratu": {"supports_tools": True, "supports_vision": False}},
    native_reasoning_details_type="xratu.native_assistant",
    classify_api_error=classify_error,
    model_setup_flow=setup_flow,
    setup_reasoning_efforts=reasoning_efforts,
))

# Each engine is a normal Hermes provider row. The same /model UI and
# conversation-scoped provider/model settings work on every Hermes client.
for _engine, _label in [('native','Native'),('codex','Codex'),('claude','Claude Code'),
                        ('opencode','OpenCode'),('antigravity','Antigravity')]:
    def _efforts(model, engine=_engine):
        from .models import ENGINES, levels
        return levels(ENGINES[engine],model)
    register_provider(XratuProfile(
        name='xratu-'+_engine, display_name='Xratu · '+_label,
        picker_after='xratu', picker_group=('xratu','Xratu','Engines served by Xratu'),
        description='Xratu '+_label+' engine', auth_type='external_process',
        base_url='process://xratu-'+_engine, process_command='xratu', process_args=('serve',),
        supports_streaming=True, supports_health_check=False,
        default_aux_model='xratu', native_reasoning_details_type='xratu.native_assistant',
        classify_api_error=classify_error, setup_reasoning_efforts=_efforts,
    ))
