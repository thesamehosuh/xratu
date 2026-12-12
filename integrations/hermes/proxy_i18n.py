"""Resolve chat controls in the current Hermes profile."""

from agent.secret_scope import get_secret
from hermes_cli.config import load_config_readonly

# Hermes does not ship a Persian catalog yet. Also honor an explicit fa
# preference in display.language when its global resolver falls back to en.
LABELS = {
    'status_on': ('Proxy on · {node}', 'پروکسی روشنه · {node}'),
    'status_off': ('Proxy off', 'پروکسی خاموشه'),
    'saved_node': ('Saved choice · {node}', 'انتخاب قبلی · {node}'),
    'this_chat': ('Only for this chat', 'فقط برای همین گفتگو'),
    'turn_on': ('Turn on', 'روشن کن'),
    'turn_off': ('Turn off', 'خاموش کن'),
    'change_node': ('Choose node', 'انتخاب نود'),
    'close': ('Close', 'بستن'),
    'unchanged': ('No changes made.', 'چیزی عوض نشد.'),
    'previous': ('Previous', 'قبلی'),
    'next': ('Next', 'بعدی'),
    'back': ('Back', 'برگشت'),
    'choose_node': ('Choose a node · {page}/{pages}', 'یه نود انتخاب کن · {page}/{pages}'),
    'node_list': ('Nodes · {page}/{pages}', 'نودها · {page}/{pages}'),
    'latency': ('{ms} ms', '{ms} میلی ثانیه'),
    'fastest': ('Fastest node', 'سریع ترین نود'),
    'auto': ('Automatic', 'خودکار'),
    'opencode-smart': ('OpenCode smart', 'انتخاب هوشمند اوپن کد'),
    'direct': ('Direct', 'مستقیم'),
    'xratu_default': ('Xratu default', 'پیش فرض اکسراتو'),
    'unavailable_node': ('Unavailable node', 'نود در دسترس نیست'),
    'locked': ('Open Xratu Desktop to unlock saved nodes.', 'برای دسترسی به نودهای ذخیره شده، اکسراتو رو باز کن.'),
    'missing_core': ('Install the proxy core in Xratu network settings.', 'هسته پروکسی رو از تنظیمات شبکه اکسراتو نصب کن.'),
    'disabled': ('Enable the built-in proxy in Xratu network settings to use this choice.', 'برای استفاده از این انتخاب، پروکسی داخلی رو توی تنظیمات شبکه اکسراتو روشن کن.'),
    'offline': ('Xratu is offline.', 'اکسراتو آفلاینه.'),
    'no_nodes': ('Add or enable a node in Xratu network settings.', 'توی تنظیمات شبکه اکسراتو یه نود اضافه یا فعال کن.'),
    'list_first': ('Run /proxy list first.', 'اول /proxy list رو بزن.'),
    'bad_number': ('Choose a number from /proxy list.', 'یه شماره از /proxy list انتخاب کن.'),
    'bad_page': ('Choose a page from 1 to {pages}.', 'یه صفحه از ۱ تا {pages} انتخاب کن.'),
    'node_gone': ('That node is unavailable. Choose another with /proxy nodes.', 'این نود در دسترس نیست. با /proxy nodes یه نود دیگه انتخاب کن.'),
    'node_not_found': ('No enabled node named “{name}”. Try /proxy list.', 'نود فعالی به اسم «{name}» پیدا نشد. /proxy list رو بزن.'),
    'number_hint': ('Use /proxy 2 to select node 2. See another page with /proxy list 2.',
                    'برای انتخاب نود ۲ بزن /proxy 2 و برای صفحه دوم بزن /proxy list 2'),
    'short_help': ('/proxy on · /proxy off · /proxy list', '/proxy on · /proxy off · /proxy list'),
    'help': ('/proxy on · /proxy off · /proxy status\n/proxy nodes · /proxy list [page]\n/proxy 2 · /proxy use <name>',
             '/proxy on · /proxy off · /proxy status\n/proxy nodes · /proxy list [صفحه]\n/proxy 2 · /proxy use <نام>'),
    'no_chat': ('Open a chat first. No changes made.', 'اول یه گفتگو باز کن. چیزی عوض نشد.'),
    'off_saved': ('Proxy off for this chat.', 'پروکسی برای این گفتگو خاموش شد.'),
    'on_saved': ('Proxy on for this chat · {node}', 'پروکسی برای این گفتگو روشن شد · {node}'),
    'error': ('Couldn’t update the proxy. {detail}', 'تنظیم پروکسی انجام نشد. {detail}'),
}


def translator():
    lang = get_secret('HERMES_LANGUAGE') or (load_config_readonly().get('display') or {}).get('language') or 'en'
    index = int(str(lang).lower().replace('_', '-').split('-')[0] == 'fa')
    return lambda key, **values: LABELS[key][index].format(**values)
