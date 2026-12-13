"""Safe app-wide model metadata for Hermes' native /model provider rows."""

import time

from .config import load_settings
from .protocol import digest
from .proxy import store

ENGINES = {'native':'xratu', 'codex':'codex', 'claude':'claude', 'opencode':'opencode', 'antigravity':'antigravity'}
_memo = {}


def engine_for(provider):
    return ENGINES.get(provider.removeprefix('xratu-')) if provider != 'xratu' else None


def index(*, cached_only=False):
    settings = load_settings()
    identity = digest({'profile':settings.profile, **{k:settings.options.get(k) for k in ('url','dataDir','token')}})
    saved = store().get('model_catalog') or {}
    data = saved.get('data') if saved.get('binding') == identity else None
    now = time.time()
    if cached_only:
        return data
    previous = _memo.get(identity)
    if previous and now-previous[0] < 60:
        return previous[1]
    if data and now-saved.get('at',0) < 60:
        _memo[identity] = (now,data)
        return data
    from .client import catalog
    try:
        raw = catalog(passive=True)
        data = {row['id']:{'available':bool(row.get('available')), 'models':[
            {key:model[key] for key in ('id','label','reasoningLevels','supportsReasoning','contextWindow') if key in model}
            for model in row.get('models') or []]} for row in raw['engines']}
        store().set('model_catalog',{'binding':identity,'at':now,'data':data})
    except (RuntimeError, ValueError, OSError):
        pass  # Keep a last-known catalog when the server is offline; never start it from another provider's picker.
    _memo[identity] = (now,data)
    return data


def rows(engine, *, cached_only=False):
    engine = engine or load_settings().options['engineId']
    return ((index(cached_only=cached_only) or {}).get(engine) or {}).get('models',[])


def levels(engine, model):
    row = next((row for row in rows(engine,cached_only=True) if row['id']==model),{})
    if 'reasoningLevels' in row:
        return tuple(row['reasoningLevels'])
    return () if row.get('supportsReasoning') is False else None


def clear():
    _memo.clear()
    store().set('model_catalog', None)
