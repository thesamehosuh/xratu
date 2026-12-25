"""Ordered interactive setup, using Hermes' provider-owned setup hook."""

import sys
import os

from hermes_cli.auth_model_picker import prompt_model_selection
from hermes_cli.config import atomic_config_replace, get_config_path, read_user_config_raw, clear_model_endpoint_credentials
from hermes_cli.model_setup import note_setup_failure, persist_model_selection

from .client import catalog, inspect_server
from .proxy_i18n import translator


def choose(title, rows, current=None):
    t = translator()
    if not rows:
        raise ValueError(t('choose_empty', title=title))
    options = [(row['id'], row.get('label',row['id'])) for row in rows] + [(None,t('setup_cancel'))]
    if sys.stdin.isatty() and sys.stdout.isatty() and os.environ.get('TERM') != 'dumb':
        from prompt_toolkit.shortcuts import choice
        return choice(title, options=options, default=current if any(k==current for k,_ in options[:-1]) else options[0][0])
    print(title)
    for number, (_, label) in enumerate(options,1):
        print(f'  {number}. {label}')
    text = input(t('choice')).strip()
    if not text:
        return current if any(k==current for k,_ in options[:-1]) else options[0][0]
    try: return options[int(text)-1][0] if 1 <= int(text) <= len(options) else None
    except ValueError: return None


def configure(config, current_model='', args=None):
    t = translator()
    try:
        print(t('setup_connect'))
        print(inspect_server(ensure=True)['detail'])
        saved = config.get('xratu',{})
        root = catalog()
        engines = [{**row,'label':row['label'] + ('' if row.get('available') else t('not_installed'))} for row in root['engines']]
        engine = choose(t('select_engine'), engines, saved.get('engine_id',root.get('activeEngine')))
        if engine is None: return
        providers = catalog(engine)
        choices = providers['providers']
        provider = choices[0]['id'] if len(choices)==1 else choose(t('select_provider'), choices, saved.get('connection_id') if engine=='xratu' else saved.get('model_metadata',{}).get('provider'))
        if provider is None: return
        available = catalog(engine,provider)
        if available.get('warning'):
            print(t('catalog_warning', warning=available['warning']))
        models = available['models']
        model = prompt_model_selection([row['id'] for row in models], current_model=current_model or available.get('defaultModel',''), title=t('select_model'))
        if model is None: return
        metadata = next((row for row in models if row['id']==model),{})
        # Commit the model and plugin route in one atomic config replacement.
        # OAuth state is touched only after that write succeeds.
        raw = read_user_config_raw()
        previous = raw.get('model', {})
        section = dict(previous) if isinstance(previous, dict) else {}
        section.update(default=model, provider='xratu', base_url='process://xratu', api_mode='chat_completions')
        clear_model_endpoint_credentials(section)
        raw['model'] = section
        native = dict(raw.get('xratu',{}))
        native.update(engine_id=engine,model_metadata={key:metadata[key] for key in ('id','reasoningLevels','supportsReasoning') if key in metadata})
        native['model_metadata']['id']=model
        native['model_metadata']['provider']=provider
        native.pop('thinking_level',None)
        if engine=='xratu': native['connection_id']=provider
        else: native.pop('connection_id',None)
        raw['xratu'] = native
        atomic_config_replace(get_config_path(),raw)
        config.update(model=section,xratu=native)
        chain = [engine,provider,model] if len(choices)>1 else [engine,model]
        print(t('setup_selected', chain=' → '.join(chain)))
        try:
            persist_model_selection(model, 'xratu', base_url='process://xratu', api_mode='chat_completions')
        except (RuntimeError, ValueError, OSError) as error:
            print(t('setup_cleanup_failed', error=error))
        # Hermes follows this hook with its own reasoning picker. Keeping that
        # step in core also preserves its current-model reasoning command.
    except (KeyboardInterrupt,EOFError):
        print(t('setup_cancelled'))
    except (RuntimeError,ValueError,OSError) as error:
        print(t('setup_failed', error=error))
        note_setup_failure('no_models')
