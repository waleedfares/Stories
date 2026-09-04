import type { Lang } from "./types"

export const strings = {
  currency: { en: "NIS", ar: "شيكل" },
  tagline: { en: "Resto Cafe", ar: "ريستو كافيه" },
  table: { en: "Table", ar: "طاولة" },
  search: { en: "Search the menu", ar: "ابحث في القائمة" },
  loadingMenu: { en: "Loading menu...", ar: "جاري تحميل القائمة..." },
  retry: { en: "Try again", ar: "إعادة المحاولة" },
  noItems: { en: "No items.", ar: "لا توجد عناصر." },
  loadError: {
    en: "Something went wrong while loading the menu.",
    ar: "حدث خطأ أثناء تحميل القائمة.",
  },
  loadErrorConnection: {
    en: "We couldn't load the menu. Please check your connection and try again.",
    ar: "لم نتمكن من تحميل القائمة. يرجى التحقق من اتصالك والمحاولة مرة أخرى.",
  },
  tableConnectionError: {
    en: "We couldn't verify your table. Please check your connection and try again, or re-scan the QR code on your table.",
    ar: "لم نتمكن من التحقق من طاولتك. يرجى التحقق من اتصالك والمحاولة مرة أخرى، أو إعادة مسح رمز QR على طاولتك.",
  },
  orderFailed: {
    en: "We couldn't place your order. Please check your connection and try again.",
    ar: "لم نتمكن من إرسال طلبك. يرجى التحقق من اتصالك والمحاولة مرة أخرى.",
  },
  orderNetwork: {
    en: "Network error. Your order was not sent — please check your connection and try again.",
    ar: "خطأ في الشبكة. لم يتم إرسال طلبك — يرجى التحقق من اتصالك والمحاولة مرة أخرى.",
  },
  orderErrors: {
    invalidTableToken: {
      en: "Your table session is invalid. Please re-scan the QR code on your table to order.",
      ar: "جلسة طاولتك غير صالحة. يرجى إعادة مسح رمز QR على طاولتك للطلب.",
    },
    nameRequired: {
      en: "Please enter your name before placing the order.",
      ar: "يرجى إدخال اسمك قبل تأكيد الطلب.",
    },
    emptyOrder: {
      en: "Your cart is empty. Please add items before placing the order.",
      ar: "سلتك فارغة. يرجى إضافة عناصر قبل تأكيد الطلب.",
    },
    tooManyItems: {
      en: "Your order has too many items (maximum 50). Please remove some items and try again.",
      ar: "طلبك يحتوي على عناصر كثيرة (الحد الأقصى 50). يرجى إزالة بعض العناصر والمحاولة مرة أخرى.",
    },
    badQuantity: {
      en: "Item quantity must be between 1 and 99. Please adjust your cart.",
      ar: "يجب أن تكون كمية العنصر بين 1 و99. يرجى تعديل سلتك.",
    },
    itemNotFound: {
      en: "An item in your order is no longer on the menu. Please review your cart and try again.",
      ar: "أحد عناصر طلبك لم تعد موجودة في القائمة. يرجى مراجعة سلتك والمحاولة مرة أخرى.",
    },
    itemUnavailable: {
      en: "Sorry, an item in your order is no longer available. Please review your cart.",
      ar: "عذرًا، أحد عناصر طلبك لم يعد متوفرًا. يرجى مراجعة سلتك.",
    },
    itemNotServed: {
      en: "An item in your order isn't served at this time. Please review your cart.",
      ar: "أحد عناصر طلبك لا يُقدَّم في هذا الوقت. يرجى مراجعة سلتك.",
    },
  },
  invalidLink: { en: "Invalid table link", ar: "رابط الطاولة غير صالح" },
  invalidLinkHint: {
    en: "This link isn't linked to a table. Please scan the QR code placed on your table.",
    ar: "هذا الرابط غير مرتبط بأي طاولة. يرجى مسح رمز QR الموجود على طاولتك.",
  },
  add: { en: "Add", ar: "أضف" },
  addToOrder: { en: "Add to order", ar: "أضف إلى الطلب" },
  viewCart: { en: "View Cart", ar: "عرض السلة" },
  items: { en: "items", ar: "عناصر" },
  item: { en: "item", ar: "عنصر" },
  yourOrder: { en: "Your Order", ar: "طلبك" },
  emptyCart: { en: "Your cart is empty", ar: "سلتك فارغة" },
  emptyCartHint: {
    en: "Browse the menu and add something delicious.",
    ar: "تصفح القائمة وأضف شيئًا لذيذًا.",
  },
  subtotal: { en: "Subtotal", ar: "المجموع الفرعي" },
  total: { en: "Total", ar: "الإجمالي" },
  customerName: { en: "Your name", ar: "اسمك" },
  customerNamePlaceholder: { en: "e.g. Sara", ar: "مثال: سارة" },
  notes: { en: "Notes", ar: "ملاحظات" },
  notesPlaceholder: {
    en: "e.g. no onions, extra spicy",
    ar: "مثال: بدون بصل، حار إضافي",
  },
  payment: { en: "Payment", ar: "الدفع" },
  payWaiter: { en: "Pay at Table", ar: "الدفع على الطاولة" },
  payWaiterHint: { en: "Cash or card with your waiter", ar: "نقدًا أو ببطاقة مع النادل" },
  placeOrder: { en: "Place Order", ar: "تأكيد الطلب" },
  placing: { en: "Placing order…", ar: "جارٍ إرسال الطلب…" },
  orderPlaced: { en: "Order placed!", ar: "تم إرسال الطلب!" },
  orderPlacedHint: {
    en: "Your order has been sent to the kitchen. A waiter will be with you shortly.",
    ar: "تم إرسال طلبك إلى المطبخ. سيأتي النادل إليك قريبًا.",
  },
  newOrder: { en: "Start a new order", ar: "ابدأ طلبًا جديدًا" },
  close: { en: "Close", ar: "إغلاق" },
  remove: { en: "Removed", ar: "تمت الإزالة" },
  estimatedTime: { en: "Estimated", ar: "الوقت التقديري" },
  minutes: { en: "minutes", ar: "دقائق" },
  required: { en: "Required", ar: "مطلوب" },
  optional: { en: "Optional", ar: "اختياري" },
  chooseOne: { en: "Choose one", ar: "اختر واحدًا" },
  chooseAny: { en: "Choose any", ar: "اختر ما تريد" },
  nameError: { en: "Please enter your name", ar: "الرجاء إدخال اسمك" },
  unavailable: { en: "Unavailable", ar: "غير متوفر" },
  notServedTime: { en: "Not served at this time", ar: "لا يُقدَّم في هذا الوقت" },
  notServedToday: { en: "Not served today", ar: "لا يُقدَّم اليوم" },
  notServedHint: {
    en: "You can't add this to your order right now.",
    ar: "لا يمكنك إضافته إلى طلبك الآن.",
  },
  viewOnlyBanner: {
    en: "Please tap the card on your table to unlock ordering.",
    ar: "يرجى لمس بطاقة طاولتك لفتح إمكانية الطلب",
  },
  sessionExpiredBanner: {
    en: "Session expired — please tap your table card again to keep ordering.",
    ar: "انتهت الجلسة — يرجى لمس بطاقة طاولتك مرة أخرى للمتابعة.",
  },
  tapToOrder: {
    en: "Tap table card to unlock ordering",
    ar: "المس بطاقة طاولتك لفتح إمكانية الطلب",
  },
} as const

export function t(key: keyof typeof strings, lang: Lang): string {
  // `orderErrors` is a nested map consumed via orderErrorCopy(); the top-level
  // t() helper only ever receives flat {en, ar} entries.
  return (strings[key] as { en: string; ar: string })[lang]
}
