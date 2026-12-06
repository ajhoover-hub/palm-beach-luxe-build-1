import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { Resend } from "https://esm.sh/resend@2.0.0";
import { contactEmail, contactPhone, mailtoHref, telHref } from "../_shared/contact-fields.ts";

const resend = new Resend(Deno.env.get("RESEND_API_KEY"));

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

interface ContactEmailRequest {
  firstName: string;
  lastName?: string;
  email: string;
  phone?: string;
  message?: string;
  style?: string;
  source?: string;
  projectType?: string;
  timeline?: string;
  ownsLot?: string;
  investmentRange?: string;
}

const escapeHtml = (value: unknown): string =>
  String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const handler = async (req: Request): Promise<Response> => {
  // Handle CORS preflight requests
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const {
      firstName,
      lastName = "",
      email: rawEmail,
      phone: rawPhone,
      message = "",
      style,
      source,
      projectType,
      timeline,
      ownsLot,
      investmentRange,
    }: ContactEmailRequest = await req.json();

    // Validate required fields. Style Book inquiries don't require lastName or message.
    const isStyleBook = source === "style-book";
    if (!firstName || !rawEmail || (!isStyleBook && (!lastName || !message))) {
      return new Response(
        JSON.stringify({ error: "Missing required fields" }),
        {
          status: 400,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        }
      );
    }

    const email = contactEmail(rawEmail);
    const hasPhone = typeof rawPhone === "string" ? rawPhone.trim() !== "" : rawPhone != null;
    const phone = hasPhone ? contactPhone(rawPhone) : undefined;
    if (!email || (hasPhone && !phone)) {
      return new Response(
        JSON.stringify({ error: "Email and phone must be a single plain address and phone number" }),
        {
          status: 400,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        }
      );
    }

    const fullName = `${firstName}${lastName ? " " + lastName : ""}`.trim();
    const investmentDisplay = !isStyleBook
      ? (investmentRange?.trim() ? investmentRange : "Not specified")
      : "";
    console.log("Sending contact form email for:", fullName, email, "source:", source);

    // Send notification email to the team
    const teamEmailResponse = await resend.emails.send({
      from: "Beau Monde Builders <onboarding@resend.dev>",
      to: ["aj@bmbpalmbeach.com"],
      subject: isStyleBook
        ? `Style Book Inquiry — ${style ?? "Unspecified"} — ${fullName}`
        : `New Contact Form Submission from ${fullName}`,
      html: `
        <div style="font-family: Georgia, serif; max-width: 600px; margin: 0 auto; padding: 40px 20px;">
          <h1 style="color: #B8860B; font-weight: 300; font-size: 28px; margin-bottom: 30px;">${isStyleBook ? "Style Book Inquiry" : "New Contact Form Submission"}</h1>

          ${isStyleBook && style ? `
          <div style="background: #f4efe4; padding: 24px 30px; margin-bottom: 20px; border-left: 3px solid #B8860B;">
            <p style="margin: 0; color: #555; font-size: 12px; letter-spacing: 0.2em; text-transform: uppercase;">Style of Interest</p>
            <p style="margin: 8px 0 0; color: #0f2a3d; font-size: 22px;">${escapeHtml(style)}</p>
          </div>` : ""}

          <div style="background: #f9f9f9; padding: 30px; margin-bottom: 30px;">
            <h2 style="color: #333; font-size: 18px; margin-bottom: 20px;">Contact Details</h2>
            <p style="margin: 10px 0; color: #555;"><strong>Name:</strong> ${escapeHtml(fullName)}</p>
            <p style="margin: 10px 0; color: #555;"><strong>Email:</strong> <a href="${escapeHtml(mailtoHref(email))}" style="color: #B8860B;">${escapeHtml(email)}</a></p>
            ${phone ? `<p style="margin: 10px 0; color: #555;"><strong>Phone:</strong> <a href="${escapeHtml(telHref(phone))}" style="color: #B8860B;">${escapeHtml(phone)}</a></p>` : ''}
            ${projectType ? `<p style="margin: 10px 0; color: #555;"><strong>Project type:</strong> ${escapeHtml(projectType)}</p>` : ''}
            ${timeline ? `<p style="margin: 10px 0; color: #555;"><strong>Timeline:</strong> ${escapeHtml(timeline)}</p>` : ''}
            ${ownsLot ? `<p style="margin: 10px 0; color: #555;"><strong>Owns a lot:</strong> ${escapeHtml(ownsLot)}</p>` : ''}
            ${investmentDisplay ? `<p style="margin: 10px 0; color: #555;"><strong>Investment range:</strong> ${escapeHtml(investmentDisplay)}</p>` : ''}
          </div>

          ${message ? `<div style="background: #f9f9f9; padding: 30px;">
            <h2 style="color: #333; font-size: 18px; margin-bottom: 20px;">Message</h2>
            <p style="color: #555; line-height: 1.6; white-space: pre-wrap;">${escapeHtml(message)}</p>
          </div>` : ""}

          <p style="color: #999; font-size: 12px; margin-top: 30px; text-align: center;">
            This email was sent from the Beau Monde Builders ${isStyleBook ? "Style Book" : "contact form"}.
          </p>
        </div>
      `,
    });

    console.log("Team notification email sent:", teamEmailResponse);

    // Send confirmation email to the user
    const userEmailResponse = await resend.emails.send({
      from: "Beau Monde Builders <onboarding@resend.dev>",
      to: [email],
      subject: isStyleBook
        ? "Thank You — Your Style Book Inquiry"
        : "Thank You for Contacting Beau Monde Builders",
      html: `
        <div style="font-family: Georgia, serif; max-width: 600px; margin: 0 auto; padding: 40px 20px;">
          <h1 style="color: #B8860B; font-weight: 300; font-size: 28px; margin-bottom: 30px;">Thank You, ${escapeHtml(firstName)}</h1>

          <p style="color: #555; line-height: 1.8; font-size: 16px;">
            ${isStyleBook && style
              ? `We've noted your interest in <strong>${escapeHtml(style)}</strong> and appreciate you reaching out to Beau Monde Builders.`
              : "We have received your message and appreciate you reaching out to Beau Monde Builders."}
          </p>

          <p style="color: #555; line-height: 1.8; font-size: 16px;">
            Our team will review your inquiry and respond within one business day to schedule your private consultation.
          </p>
          ${!isStyleBook || projectType || timeline || ownsLot ? `
          <div style="background: #f9f9f9; padding: 24px 30px; margin-top: 8px;">
            ${projectType ? `<p style="margin: 8px 0; color: #555;"><strong>Project type:</strong> ${escapeHtml(projectType)}</p>` : ''}
            ${timeline ? `<p style="margin: 8px 0; color: #555;"><strong>Timeline:</strong> ${escapeHtml(timeline)}</p>` : ''}
            ${ownsLot ? `<p style="margin: 8px 0; color: #555;"><strong>Owns a lot:</strong> ${escapeHtml(ownsLot)}</p>` : ''}
            ${investmentDisplay ? `<p style="margin: 8px 0; color: #555;"><strong>Investment range:</strong> ${escapeHtml(investmentDisplay)}</p>` : ''}
          </div>` : ''}
          
          <div style="margin-top: 40px; padding-top: 30px; border-top: 1px solid #eee;">
            <p style="color: #333; font-weight: 500; margin-bottom: 10px;">Beau Monde Builders Palm Beach</p>
            <p style="color: #777; font-size: 14px; margin: 5px 0;">205 Worth Avenue, Suite 120</p>
            <p style="color: #777; font-size: 14px; margin: 5px 0;">Palm Beach, FL 33480</p>
            <p style="color: #777; font-size: 14px; margin: 5px 0;">(561) 646-8992</p>
          </div>
        </div>
      `,
    });

    console.log("User confirmation email sent:", userEmailResponse);

    return new Response(
      JSON.stringify({ success: true, message: "Emails sent successfully" }),
      {
        status: 200,
        headers: { "Content-Type": "application/json", ...corsHeaders },
      }
    );
  } catch (error: any) {
    console.error("Error in send-contact-email function:", error);
    return new Response(
      JSON.stringify({ error: error.message }),
      {
        status: 500,
        headers: { "Content-Type": "application/json", ...corsHeaders },
      }
    );
  }
};

serve(handler);
