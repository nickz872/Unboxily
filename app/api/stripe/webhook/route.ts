import {NextRequest,NextResponse} from "next/server";
import {createHmac,timingSafeEqual} from "node:crypto";
export const runtime="nodejs";
export async function POST(req:NextRequest){
 const signing=process.env.STRIPE_WEBHOOK_SECRET,key=process.env.STRIPE_SECRET_KEY,db=process.env.NEXT_PUBLIC_SUPABASE_URL,secret=process.env.SUPABASE_SECRET_KEY;
 if(!signing||!key?.startsWith("sk_test_")||!db||!secret)return new NextResponse("Not configured",{status:503});
 const raw=await req.text();const sig=req.headers.get("stripe-signature")||"";
 const parts=sig.split(",");const t=parts.find(x=>x.startsWith("t="))?.slice(2);
 if(!t||!/^\d+$/.test(t)||Math.abs(Date.now()/1000-Number(t))>300)return new NextResponse("Invalid timestamp",{status:400});
 const expected=createHmac("sha256",signing).update(t+"."+raw).digest();
 if(!parts.filter(x=>x.startsWith("v1=")).some(x=>{const h=x.slice(3);return /^[a-f0-9]{64}$/i.test(h)&&timingSafeEqual(expected,Buffer.from(h,"hex"))}))return new NextResponse("Invalid signature",{status:400});
 try{
 const event=JSON.parse(raw);
 if(event.livemode!==false)return new NextResponse("Sandbox only",{status:400});
 if(!["checkout.session.completed","checkout.session.async_payment_succeeded"].includes(event.type))return NextResponse.json({received:true});
 const id=event.data.object.id;
 if(typeof id!=="string"||!id.startsWith("cs_test_"))throw Error("Invalid session");
 const res=await fetch("https://api.stripe.com/v1/checkout/sessions/"+encodeURIComponent(id),{headers:{Authorization:"Bearer "+key},cache:"no-store"});
 if(!res.ok)throw Error("Stripe lookup failed");const s=await res.json();
 if(s.payment_status!=="paid")return NextResponse.json({received:true});
 if(s.livemode!==false||s.mode!=="payment"||s.metadata?.order_id!==s.client_reference_id)throw Error("Session mismatch");
 const result=await fetch(db+"/rest/v1/rpc/fulfill_paid_gift",{method:"POST",headers:{apikey:secret,Authorization:"Bearer "+secret,"Content-Type":"application/json"},body:JSON.stringify({p_event:event.id,p_order:s.client_reference_id,p_session:s.id,p_amount:s.amount_total,p_currency:s.currency})});
 if(!result.ok)throw Error("Fulfillment failed");return NextResponse.json({received:true});
 }catch{return new NextResponse("Retry fulfillment",{status:500});}
}
