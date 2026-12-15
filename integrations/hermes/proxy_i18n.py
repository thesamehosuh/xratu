"""Resolve chat controls in the current Hermes profile."""

from agent.secret_scope import get_secret
from hermes_cli.config import load_config_readonly

# Hermes does not ship a Persian catalog yet. Also honor an explicit fa
# preference in display.language when its global resolver falls back to en.
LABELS = {
    'choose_empty': ('{title} No choices are available. Configure this engine/provider in Xratu first.', '{title} گزینه ای نیست. اول این موتور یا ارائه دهنده رو توی خراتو تنظیم کن.'),
    'setup_cancel': ('Cancel (keep current settings)', 'لغو (حفظ تنظیمات فعلی)'),
    'choice': ('Choice: ', 'انتخاب: '),
    'setup_connect': ('Connecting to Xratu (starting xratu serve in the background if needed)...', 'در حال اتصال به خراتو…'),
    'not_installed': (' — not installed', ' — نصب نشده'),
    'select_engine': ('Select Xratu engine:', 'موتور خراتو رو انتخاب کن:'),
    'select_provider': ('Select provider:', 'ارائه دهنده رو انتخاب کن:'),
    'select_model': ('Select model:', 'مدل رو انتخاب کن:'),
    'catalog_warning': ('Catalog unavailable ({warning}); the saved model and custom entry remain available.', 'فهرست مدل ها در دسترس نیست ({warning}). مدل ذخیره شده و ورود مدل دلخواه در دسترسن.'),
    'setup_selected': ('Xratu selected: {chain}', 'انتخاب خراتو: {chain}'),
    'setup_cancelled': ('\nXratu setup cancelled; current selection kept.', '\nتنظیم خراتو لغو شد. انتخاب فعلی حفظ شد.'),
    'setup_cleanup_failed': ('Model saved, but the previous login could not be disabled: {error}', 'مدل ذخیره شد ولی خروج از حساب قبلی انجام نشد: {error}'),
    'setup_failed': ('Xratu setup failed: {error}', 'تنظیم خراتو انجام نشد: {error}'),
    'pause_prefix': ('Xratu thread {sessionId} is waiting.', 'گفتگوی خراتو {sessionId} منتظره.'),
    'pause_approval': ('To approve this batch once, reply `xratu:approve {approvalId}`. To deny it, reply `xratu:deny {approvalId}`.', 'برای تایید این دسته فقط یک بار، بفرست `xratu:approve {approvalId}`. برای رد کردنش بفرست `xratu:deny {approvalId}`.'),
    'pause_answer': ('Reply `xratu:answer {questionId} {{"question-id":["answer"]}}`. Replace question-id with the displayed question ID and answer with your response.', 'بفرست `xratu:answer {questionId} {{"question-id":["answer"]}}`. به جای question-id شناسه سوال و به جای answer جوابت رو بنویس.'),
    'pause_secret': ("Complete the secret request in Xratu's own interface. Credentials must not be sent in this conversation. Then reply `xratu:resume`. Reply `xratu:cancel` to stop the run.", 'اطلاعات محرمانه رو توی خود خراتو وارد کن. اون ها رو توی این گفتگو نفرست. بعد بفرست `xratu:resume`. برای توقف اجرا بفرست `xratu:cancel`.'),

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
    'locked': ('Saved nodes are locked. Retry /proxy when the host keyring is available.', 'نودهای ذخیره شده قفل هستن. وقتی کلیددان سیستم در دسترس بود دوباره /proxy رو بزن.'),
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
