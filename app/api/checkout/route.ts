import { NextRequest, NextResponse } from "next/server";
export const runtime="nodejs";
const prices={basic:"price_1Ukd2YHg42aqlHVLiuYG0Y9l",premium:"price_1Ukd2aHg42aqlHVLk4JiGz2x",deluxe:"price_1Ukd2cHg42aqlHVLWPmq2eyb"};
export async function POST(req:NextRequest){
 const key=process.env.STRIPE_SECRET_KEY;
 const db=process.env.NEXT_PUBLIC_SUPABASE_URL;
 const pub=process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
 const secret=process.env.SUPABASE_SECRET_KEY;
 if(!key?.startsWith("sk_test_")||!db||!pub||!secret)return NextResponse.json({error:"Sandbox checkout is not configured."},{status:503});
 // Only the Basic tier is implemented in the current studio.
 const auth=req.headers.get("authorization");
 if(!auth?.startsWith("Bearer "))return NextResponse.json({error:"Sign in first."},{status:401});
 try{
 const body=await req.json();const id=body.giftId;
 if(typeof id!=="string"||!/^[0-9a-f-]{36}$/i.test(id))return NextResponse.json({error:"Invalid gift."},{status:400});
 const user=await fetch(db+"/auth/v1/user",{headers:{apikey:pub,Authorization:auth},cache:"no-store"});
 if(!user.ok)return NextResponse.json({error:"Sign in again."},{status:401});
 const owner=await user.json();
 const headers={apikey:secret,Authorization:"Bearer "+secret,"Content-Type":"application/json",Prefer:"return=representation"};
 const g=await fetch(db+"/rest/v1/gifts?id=eq."+id+"&owner_id=eq."+owner.id+"&select=id",{headers,cache:"no-store"});
 if(!g.ok||!(await g.json()).length)return NextResponse.json({error:"Gift not found."},{status:404});
 const create=await fetch(db+"/rest/v1/orders?on_conflict=gift_id",{method:"POST",headers:{...headers,Prefer:"resolution=ignore-duplicates,return=representation"},body:JSON.stringify({gift_id:id,tier:"basic",amount:499})});
 if(!create.ok)throw Error("Order creation failed");
 const read=await fetch(db+"/rest/v1/orders?gift_id=eq."+id,{headers,cache:"no-store"});
 if(!read.ok)throw Error("Order lookup failed");const [order]=await read.json();
 if(!order||order.status!=="pending"||order.tier!=="basic")return NextResponse.json({error:"Order is not payable."},{status:409});
 const base=process.env.APP_BASE_URL;
 if(!base||!base.startsWith("https://"))throw Error("Missing application URL");
 const params=new URLSearchParams({mode:"payment","line_items[0][price]":prices.basic,"line_items[0][quantity]":"1",success_url:base+"/?checkout=returned",cancel_url:base+"/?checkout=cancelled",client_reference_id:order.id,"metadata[order_id]":order.id,"automatic_tax[enabled]":"true","billing_address_collection":"required"});
 const stripe=await fetch("https://api.stripe.com/v1/checkout/sessions",{method:"POST",headers:{Authorization:"Bearer "+key,"Content-Type":"application/x-www-form-urlencoded","Idempotency-Key":"unboxily-checkout-"+order.id},body:params});
 if(!stripe.ok)throw Error("Stripe checkout unavailable");const session=await stripe.json();
 const save=await fetch(db+"/rest/v1/orders?id=eq."+order.id,{method:"PATCH",headers,body:JSON.stringify({stripe_session_id:session.id})});
 if(!save.ok)throw Error("Session persistence failed");
 return NextResponse.json({url:session.url});
 }catch{return NextResponse.json({error:"Checkout unavailable. Please retry later."},{status:503});}
}
