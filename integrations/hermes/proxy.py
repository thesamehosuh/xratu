"""Conversation routing shared by the model provider and slash-command companion."""

import hashlib
import shlex

from hermes_cli.plugins_state import PluginState
from . import CATALOG
from .proxy_i18n import translator

ROUTES = {'on', 'off', 'inherit', 'auto', 'direct', 'proxy', 'fastest', 'opencode-smart'}
PAGE_SIZE = 5


def store():
    return PluginState('xratu' if CATALOG else 'xratu-controls')


def scope_key(session_id='', session_key=''):
    identity = ('session:' + session_id) if session_id else ('pending:' + session_key) if session_key else ''
    return hashlib.sha256(identity.encode()).hexdigest() if identity else ''


def bind_pending(session_id, session_key):
    scope = scope_key(session_id)
    pending = scope_key(session_key=session_key)
    if scope and pending:
        for prefix in ('route.', 'preferred.', 'node-list.'):
            value = store().get(prefix + pending)
            if value is not None:
                if store().get(prefix + scope) is None:
                    store().set(prefix + scope, value)
                store().set(prefix + pending, None)
    return scope


def target_binding(settings):
    from .protocol import digest
    return digest({'profile': settings.profile, **{key: settings.options.get(key) for key in
                  ('url', 'dataDir', 'projectPath', 'projectId')}})


def label(value, limit=90):
    return ' '.join(str(value).split())[:limit]


def command(raw_args, *, ask_choice, session_id='', session_key='', **_):
    from .client import Request
    from .config import load_settings
    t = translator()
    try:
        args = shlex.split(raw_args)
        action = args[0].lower() if args else 'menu'
        if action in ('help', '--help'):
            return t('help')
        settings = load_settings()
        binding = target_binding(settings)
        scope = bind_pending(session_id, session_key) if session_id else scope_key(session_key=session_key)
        target = store().get('target.' + scope) if scope else None
        if target and target.get('binding') != binding:
            target = None

        def backend(route=None):
            request = Request(settings, {'action': 'proxy', 'options': settings.options,
                'timeoutMs': 30000, 'target': target, 'route': route})
            return next(event for event in request.events() if event['type'] == 'result')

        result = backend()
        nodes = result['nodes']
        by_id = {n['id']: n for n in nodes}
        route = (store().get('route.' + scope) if scope else None) or result.get('threadRoute') or 'direct'
        preferred = store().get('preferred.' + scope) if scope else None
        if not isinstance(preferred, dict) or preferred.get('binding') != binding:
            preferred = None

        def route_name(value):
            if value.startswith('node:'):
                node = by_id.get(value[5:])
                return label(node['name']) if node else t('unavailable_node')
            if value == 'inherit':
                default = result.get('threadDefault', 'direct')
                return route_name(default) if default != 'inherit' else t('xratu_default')
            if value == 'proxy':
                return label(result.get('activeNodeName') or t('xratu_default'))
            return t(value) if value in ROUTES else t('xratu_default')

        def notice(value):
            if result.get('vaultState') in ('locked', 'error'):
                return t('locked')
            if result['coreState'] == 'missing_binary':
                return t('missing_core')
            if result['offline']:
                return t('offline')
            if not is_off(value) and result.get('mode') != 'builtin':
                return t('disabled')
            return ''

        def is_off(value):
            return value == 'direct' or (value == 'inherit' and result.get('threadDefault') == 'direct')

        def status():
            lines = [t('status_off') if is_off(route) else t('status_on', node=route_name(route))]
            if is_off(route) and preferred:
                lines.append(t('saved_node', node=route_name(preferred['route'])))
            lines.append(t('this_chat'))
            warning = notice(route)
            if warning:
                lines.append(warning)
            return '\n'.join(lines)

        def remember_list():
            if scope:
                store().set('node-list.' + scope, {'binding': binding, 'ids': [n['id'] for n in nodes]})

        def numbered_node(number):
            listed = store().get('node-list.' + scope) if scope else None
            if not isinstance(listed, dict) or listed.get('binding') != binding:
                raise ValueError(t('list_first'))
            index = int(number) - 1
            if not 0 <= index < len(listed['ids']):
                raise ValueError(t('bad_number'))
            node_id = listed['ids'][index]
            if node_id not in by_id:
                raise ValueError(t('node_gone'))
            return 'node:' + node_id

        def node_menu(page=0, candidates=None):
            items = nodes if candidates is None else candidates
            if not items:
                return None, notice(route) or t('no_nodes')
            pages = (len(items) + PAGE_SIZE - 1) // PAGE_SIZE
            if not 0 <= page < pages:
                return None, t('bad_page', pages=pages)
            names = [label(n['name'], 55).casefold() for n in items]
            while True:
                choices = []
                for index, node in enumerate(items[page*PAGE_SIZE:(page+1)*PAGE_SIZE], page*PAGE_SIZE):
                    name = label(node['name'], 55)
                    # Only duplicate names need a visible distinction for Hermes's
                    # label-to-value mapping. IDs stay behind the buttons.
                    if not name or names.count(name.casefold()) > 1 or name.casefold() in {t(k).casefold() for k in ('next', 'previous', 'back')}:
                        name += f' ({index+1})'
                    if route == 'node:' + node['id']:
                        name = '✓ ' + name
                    latency = node.get('latencyMs')
                    if isinstance(latency, (int, float)) and latency >= 0:
                        name += ' · ' + t('latency', ms=latency)
                    choices.append({'value': 'node:' + node['id'], 'label': name})
                if page > 0:
                    choices.append({'value': 'previous', 'label': t('previous')})
                if page+1 < pages:
                    choices.append({'value': 'next', 'label': t('next')})
                choices.append({'value': 'back', 'label': t('back')})
                picked = ask_choice(t('choose_node', page=page+1, pages=pages), choices)
                if picked is None:
                    remember_list()
                    rows = [f"{nodes.index(node)+1}. {label(node['name'])}" for node in items[page*PAGE_SIZE:(page+1)*PAGE_SIZE]]
                    return None, '\n'.join([t('choose_node', page=page+1, pages=pages), *rows, t('number_hint')])
                if picked == 'back':
                    return 'back', None
                if picked not in {c['value'] for c in choices}:
                    return None, t('unchanged')
                if picked in ('next', 'previous'):
                    page += 1 if picked == 'next' else -1
                    continue
                return picked, None

        if action == 'status' and len(args) == 1:
            return status()
        if action in ('list', 'nodes', 'pick') and len(args) == 2 and not args[1].isdecimal():
            return t('bad_page', pages=max(1, (len(nodes) + PAGE_SIZE - 1) // PAGE_SIZE))
        if action == 'list':
            if len(args) > 2:
                return t('help')
            page = int(args[1]) - 1 if len(args) == 2 else 0
            pages = max(1, (len(nodes) + PAGE_SIZE - 1) // PAGE_SIZE)
            if not 0 <= page < pages:
                return t('bad_page', pages=pages)
            remember_list()
            rows = [f"{page*PAGE_SIZE+i+1}. {label(n['name'])}" for i, n in enumerate(nodes[page*PAGE_SIZE:(page+1)*PAGE_SIZE])]
            return '\n'.join([t('node_list', page=page+1, pages=pages), *(rows or [notice(route) or t('no_nodes')]), t('number_hint')])

        if action in ('nodes', 'pick', 'node') and (action != 'node' or len(args) == 1):
            if len(args) > 2:
                return t('help')
            page = int(args[1]) - 1 if len(args) == 2 else 0
            action, message = node_menu(page)
            if message:
                return message
            if action == 'back':
                action = 'menu'
        elif action.isdecimal() and len(args) == 1:
            action = numbered_node(action)
        elif action in ('node', 'use'):
            if len(args) < 2:
                return t('help')
            name = ' '.join(args[1:])
            if action == 'node' and name in by_id:
                action = 'node:' + name  # compatibility with existing scripts
            elif name.isdecimal():
                action = numbered_node(name)
            else:
                matches = [n for n in nodes if n['name'].casefold() == name.casefold()]
                if not matches:
                    return t('node_not_found', name=label(name))
                if len(matches) == 1:
                    action = 'node:' + matches[0]['id']
                else:
                    action, message = node_menu(candidates=matches)
                    if message:
                        return message
                    if action == 'back':
                        action = 'menu'
        elif action not in ROUTES | {'menu'} or len(args) > 1:
            return t('help')

        while action == 'menu':
            toggle = 'on' if is_off(route) else 'off'
            picked = ask_choice(status(), [
                {'value': toggle, 'label': t('turn_' + toggle)},
                {'value': 'nodes', 'label': t('change_node')},
                {'value': 'close', 'label': t('close')},
            ])
            if picked is None:
                return status() + '\n\n' + t('short_help')
            if picked == 'close':
                return t('unchanged')
            if picked == 'nodes':
                action, message = node_menu()
                if message:
                    return message
                if action == 'back':
                    action = 'menu'
                continue
            if picked != toggle:
                return t('unchanged')
            action = picked

        if not scope:
            return t('no_chat')
        action = {'off': 'direct'}.get(action, action)
        if action == 'on':
            action = route
            if is_off(route):
                action = preferred['route'] if preferred else 'inherit'
            if action.startswith('node:') and action[5:] not in by_id:
                return t('node_gone')
            if action == 'inherit' and result.get('threadDefault') == 'direct':
                action, message = node_menu()
                if message:
                    return message
                if action == 'back':
                    return t('unchanged')
        backend(action)  # validate availability before committing a preference
        if is_off(action) and not is_off(route):
            store().set('preferred.' + scope, {'binding': binding, 'route': route})
        elif not is_off(action):
            store().set('preferred.' + scope, {'binding': binding, 'route': action})
        store().set('route.' + scope, action)
        if is_off(action):
            return t('off_saved')
        saved = t('on_saved', node=route_name(action))
        warning = notice(action)
        return saved + '\n' + warning if warning else saved
    except (RuntimeError, ValueError, OSError) as exc:
        return t('error', detail=label(exc, 500))
