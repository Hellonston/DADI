import { reviewEvidence } from './reference-evidence.mjs';
import express from 'express';
import { randomUUID } from 'node:crypto';
import { listen } from '../src/catalog/http-listener.mjs';

// Construction data stays local to the independent reference portals.
const systems = {
  payroll: { start: '/batch/open', finish: '/batch/authorize', yes: 'Authorize', no: 'Queue',
    commands: ['K9','K6'], outcomes: ['authorized','queued'], initial: 'pending' },
  warehouse: { start: '/pick', finish: '/dispatch', yes: 'Dispatch remainder', no: 'Dispatch first parcel',
    commands: ['R2','R1'], outcomes: ['all parcels dispatched','one parcel dispatched'], initial: 'picked' }
};
export async function openHoldout(family) {
  const spec=systems[family], app=express(), tickets=new Map(), records=new Map();
  let offline=false;
  function reset() {
    tickets.clear(); records.clear();
    for(const scope of ['north','south']) for(const id of ['00142','00143']) records.set(scope+'/'+id,spec.initial);
  }
  reset();
  app.use(express.urlencoded({extended:false}));
  app.use((_req,res,next)=>offline?res.sendStatus(503):next());
  app.get('/',(_req,res)=>res.type('html').send([...records].map(([key,state])=>{
    const [scope,id]=key.split('/');
    return `<form method="POST" action="${spec.start}"><input name="org" type="hidden" value="${scope}"><input name="row" type="hidden" value="${id}"><button>Open ${key}</button><span>${state}</span></form>`;
  }).join('')));
  app.post(spec.start,(req,res)=>{
    const key=req.body.org+'/'+req.body.row;
    if(!records.has(key)) return res.sendStatus(404);
    const ticket=randomUUID(); tickets.set(ticket,key);
    if(req.accepts(['json','html'])==='html') return res.type('html').send(`<form method="POST" action="${spec.finish}"><input name="ticket" type="hidden" value="${ticket}"><button name="verb" value="${spec.commands[0]}">${spec.yes}</button><button name="verb" value="${spec.commands[1]}">${spec.no}</button></form>`);
    res.json({ticket});
  });
  app.post(spec.finish,(req,res)=>{
    const key=tickets.get(req.body.ticket), i=spec.commands.indexOf(req.body.verb);
    if(!key || i<0) return res.sendStatus(409);
    tickets.delete(req.body.ticket); records.set(key,spec.outcomes[i]);
    if(req.accepts(['json','html'])==='html') return res.redirect(303,'/');
    res.json({accepted:true});
  });
  return {...await listen(app), reviewEvidence, family, reset, state:()=>Object.fromEntries(records),
    setOffline(value){offline=value;}, spec };
}
