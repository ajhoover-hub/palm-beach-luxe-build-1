// Mirrors contactPhone() in supabase/functions/_shared/contact-fields.ts,
// which rejects anything else before an inquiry email is sent.
export const PHONE_FORMAT_MESSAGE = "Enter a phone number using digits, spaces, ( ) . - or a leading +";

export const isDialString = (value: string) => {
  const phone = value.trim();
  if (phone.length > 40 || !/^\+?[0-9(). -]+$/.test(phone)) return false;
  const digits = phone.replace(/[^0-9]/g, "").length;
  return digits >= 7 && digits <= 20;
};
