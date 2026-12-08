import type { Locale } from '../../desktop/shared/contracts';

const bundledDescriptions: Record<string, string> = {
    'finglish-normalize': 'فینگلیش رو تشخیص بده و به زبانی جواب بده که کاربر راحت تره.',
    'iran-connectivity-fallback': 'خطاهای تکراری اتصال به مدل رو بررسی کن و یه مسیر قابل استفاده پیدا کن.',
    'iran-dev-access': 'دسترسی از ایران، پرداخت و جایگزین های سرویس های برنامه نویسی رو بررسی کن.',
    'iranian-marketplaces': 'توی دیجی کالا، ترب و دیوار کالا، فروشنده و آگهی پیدا کن و قیمت ها رو مقایسه کن.',
    'jalali-dates': 'توی متن فارسی تاریخ ها رو شمسی بنویس و تاریخ های داخل کد رو همون طور نگه دار.',
    'local-llm-low-ram': 'برای سیستم کم رم مدل محلی انتخاب کن و مصرف حافظه و سرعتش رو تخمین بزن.',
    'native-downloads': 'با دانلود منیجر خراتو فایل بگیر، مسیر پروکسی رو انتخاب کن و دانلود قطع شده رو ادامه بده.',
    'natural-farsi': 'فارسی روان و خودمونی بنویس و جهت نمایش متن فارسی کنار مسیرها و کد رو درست نگه دار.',
    'xratu-proxy': 'مسیر پروکسی گفتگو، دانلود، ترمینال و مرورگر رو توی خراتو تنظیم کن.',
};

export function describeSkill(
    skill: { name: string; description: string; source?: string },
    language: Locale,
): string {
    if (language === 'fa' && skill.source === 'builtin' && Object.hasOwn(bundledDescriptions, skill.name)) {
        return bundledDescriptions[skill.name];
    }
    return skill.description;
}
