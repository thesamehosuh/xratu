"""Hermes slash-command registration; all transport UI is owned by Hermes."""


def register(ctx):
    def proxy(raw_args, *, session_id='', session_key='', platform='', source=None):
        from providers import get_provider_profile
        profile = get_provider_profile('xratu')
        handler = getattr(profile, 'proxy_command', None)
        if not handler:
            return 'Restart Hermes to load Xratu. If it is still missing, check the plugin dependencies.'
        return handler(raw_args, ask_choice=ctx.ask_choice, session_id=session_id,
                       session_key=session_key, platform=platform, source=source)

    def request_context(request, *, provider='', session_id='', **_):
        if provider not in ('xratu', 'xratu-serve','xratu-native','xratu-codex','xratu-claude','xratu-opencode','xratu-antigravity') or not session_id:
            return None
        from providers import get_provider_profile
        from gateway.session_context import get_session_env
        profile = get_provider_profile('xratu')
        if not getattr(profile, 'proxy_scope', None):
            return None
        scope = profile.proxy_scope(session_id, get_session_env('HERMES_SESSION_KEY'))
        return {'request': {**request, 'xratu_proxy_scope': scope}}

    ctx.register_command('proxy', proxy, description='Turn the proxy on or off, or choose a node',
                         args_hint='[on|off|nodes|list|status]')
    ctx.register_middleware('llm_request', request_context)
