"""Ordered interactive setup, using Hermes' provider-owned setup hook."""

import sys
import os

from hermes_cli.auth_model_picker import prompt_model_selection
from hermes_cli.config import atomic_config_replace, get_config_path, read_user_config_raw
from hermes_cli.model_setup import persist_model_selection, note_setup_failure

from .client import catalog, inspect_server


def choose(title, rows, current=None):
    if not rows:
        raise ValueError(f'{title} No choices are available. Configure this engine/provider in Xratu first.')
    options = [(row['id'], row.get('label',row['id'])) for row in rows] + [(None,'Cancel (keep current settings)')]
    if sys.stdin.isatty() and sys.stdout.isatty() and os.environ.get('TERM') != 'dumb':
        from prompt_toolkit.shortcuts import choice
        return choice(title, options=options, default=current if any(k==current for k,_ in options[:-1]) else options[0][0])
    print(title)
    for number, (_, label) in enumerate(options,1):
        print(f'  {number}. {label}')
    text = input('Choice: ').strip()
    if not text:
        return current if any(k==current for k,_ in options[:-1]) else options[0][0]
    try: return options[int(text)-1][0] if 1 <= int(text) <= len(options) else None
    except ValueError: return None


def configure(config, current_model='', args=None):
    try:
        print('Connecting to Xratu (starting xratu serve in the background if needed)...')
        print(inspect_server(ensure=True)['detail'])
        saved = config.get('xratu',{})
        root = catalog()
        engines = [{**row,'label':row['label'] + ('' if row.get('available') else ' — not installed')} for row in root['engines']]
        engine = choose('Select Xratu engine:', engines, saved.get('engine_id',root.get('activeEngine')))
        if engine is None: return
        providers = catalog(engine)
        choices = providers['providers']
        provider = choices[0]['id'] if len(choices)==1 else choose('Select provider:', choices, saved.get('connection_id') if engine=='xratu' else saved.get('model_metadata',{}).get('provider'))
        if provider is None: return
        available = catalog(engine,provider)
        if available.get('warning'):
            print(f"Catalog unavailable ({available['warning']}); the saved model and custom entry remain available.")
        models = available['models']
        model = prompt_model_selection([row['id'] for row in models], current_model=current_model or available.get('defaultModel',''), title='Select model:')
        if model is None: return
        metadata = next((row for row in models if row['id']==model),{})
        # Use the public Hermes writer for the provider/model lifecycle, including
        # its OAuth-active-provider handling. Only plugin-owned settings follow.
        section = persist_model_selection(model,'xratu',base_url='process://xratu',api_mode='chat_completions')
        raw = read_user_config_raw()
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
        print('Xratu selected: '+' → '.join(chain))
        # Hermes follows this hook with its own reasoning picker. Keeping that
        # step in core also preserves its current-model reasoning command.
    except (KeyboardInterrupt,EOFError):
        print('\nXratu setup cancelled; current selection kept.')
    except (RuntimeError,ValueError,OSError) as error:
        print(f'Xratu setup failed: {error}')
        note_setup_failure('no_models')
