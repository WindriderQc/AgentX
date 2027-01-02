/* Bounded text-only repair collection. No device, transport or permission ownership. */
(function(root){
  'use strict';
  const QUIET_MS=700,MAX_WAIT_MS=5000,CARRY_MS=30000,MAX_FRAGMENTS=4,MAX_CHARS=800;
  const normalize=text=>String(text||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[’']/g,' ').replace(/[^a-z0-9\s-]/g,' ').replace(/\s+/g,' ').trim();
  const affirmative=text=>/^(oui|non|ouais|yes|no|ok|d accord|c est ca)$/.test(normalize(text));
  const repairCue=text=>/^(non(?:\s+non)+\b|no(?:\s+no)+\b|(?:non|no)\s+(?:je|c est|pas|i|not)\b|je voulais\b|je veux dire\b|i meant\b|plutot\b|(?:stop|arrete|attends|wait)\s+\S)/.test(normalize(text));
  // Only hold a personal voice turn for an explicit, unfinished correction.
  function personalCorrection(text) {
    const words = normalize(text);
    return /\b(?:on doit|il faut|tu dois|je voudrais) (?:ajuster|corriger|rectifier|modifier|preciser)$/.test(words)
      || /^(?:(?:non )?(?:ce que je voulais dire|je voulais dire|je veux dire)|(?:no )?(?:i meant|what i meant was|we need to correct))$/.test(words);
  }
  // Only a voice opening with no referent. A prior exchange or attachment can
  // supply the missing context. Never infer a path or silently replace words.
  function clarification(text, first, language) {
    const words = normalize(text);
    const syllables = words.split(/[ -]+/);
    const fragment = syllables.length >= 5 && syllables.every(w => /^[a-z]{1,3}$/.test(w))
      && new Set(syllables).size <= 3;
    const missingQuantity = first && /^(?:(?:ok|alors|dis moi) )?combien (?:font|fait|coute|coutent) (?:ca|ceci|cela|tout ca)(?: pour .{1,42})?$/.test(words)
      && !/\b(?:un|une|deux|trois|quatre|cinq|six|sept|huit|neuf|dix|cent|mille)\b|\d/.test(words);
    const missingFile = first && /^(?:(?:peux tu|pourrais tu) )?(?:lis|lire|analyse|analyser|ouvre|ouvrir|resume|resumer|regarde|regarder) (?:moi )?(?:(?:la|le|l|cette|ce|ma|mon) )?(?:piece jointe|(?:photo|image|document|fichier) jointe?)$/.test(words);
    if (!fragment && !missingQuantity && !missingFile) return;
    const en = language === 'en';
    const reply = missingFile ? (en ? 'Which document do you mean?' : 'De quel document parles-tu ?')
      : missingQuantity ? 'Peux-tu préciser ta question ?'
      : en ? 'Could you repeat that?' : 'Peux-tu répéter ?';
    return { text: reply, language: en && !missingQuantity ? 'en' : 'fr' };
  }
  class VoiceRepair {
    constructor(conversation,isEcho){this.c=conversation;this.isEcho=isEcho;this.pending=null;this.carry=null;}
    personal() {
      return this.c.io.repairConversation === 'personal' && (this.c.session?.backend || this.c.selection?.backend) === 'hermes';
    }
    // Optional, content-free observations. A diagnostic failure never changes playback.
    observe(event, turn, fields = {}) {
      if (!this.personal() || !this.c.io.onVoiceEvidence) return;
      try { this.c.io.onVoiceEvidence({ event, turnId: turn?.id, ...fields }); } catch {}
    }
    elapsed(event, turn) {
      const onset = turn?.candidate?.onset;
      if (Number.isFinite(onset)) this.observe(event, turn, { ms: Math.max(0, Math.round(this.now() - onset)) });
    }
    now() { return this.c.io.now?.() ?? root.performance?.now?.() ?? Date.now(); }
    question(text, language) {
      if (!this.personal() || this.pending || this.carry) return;
      const session = this.c.session;
      const draft = session?.scopeId === 'personal' && !session.sessionId;
      const first = (draft || session?.turnCount === 0) && !session.attachments?.length && this.c.answeredEpoch !== this.c.epoch;
      return clarification(text, first, language);
    }
    async clarify(epoch, reply) {
      const c = this.c;
      c.activeTurn = null; c.turnPending = false;
      if (c.selection.wakeWord) c.wake.extend();
      c.listen(epoch, reply.text);
      await c.interject(reply, { preserveLanguage: true });
    }
    reset(){const p=this.pending;this.pending=null;clearTimeout(p?.quiet);clearTimeout(p?.deadline);p?.resolve(null);clearTimeout(this.carryTimer);this.carry=null;}
    speech(epoch){const p=this.pending;if(p&&p.epoch===epoch){p.hearing=true;clearTimeout(p.quiet);}}
    valid(p){return this.pending===p&&this.c.current(p.epoch)&&this.c.audio===p.audio;}
    listen(p){if(!this.valid(p))return;this.c.activeTurn=null;this.c.turnPending=false;this.c.listen(p.epoch,this.c.selection?.language==='en'?'I’m listening to your correction.':'Je t’écoute pour la correction.');}
    evidence(p,turn){
      const id=turn.timeline?.recognition?.recognitionId;if(id&&!p.ids.includes(id))p.ids.push(id);
      if(p.owner.timeline){p.owner.timeline.repairFragments=p.parts.length;p.owner.timeline.repairRecognitionIds=p.ids.slice(0,MAX_FRAGMENTS);}
    }
    arm(p) {
      clearTimeout(p.quiet);
      p.hearing = false;
      const delay = this.c.io.repairConversation === 'personal' && p.parts.length === 1 ? 1100 : QUIET_MS;
      p.quiet = setTimeout(() => this.flush(p), delay);
    }
    flush(p){
      if(!this.valid(p)||p.hearing)return;
      this.pending=null;clearTimeout(p.quiet);clearTimeout(p.deadline);this.c.audio.quiet();p.resolve(p.parts.join(' '));
    }
    expire(p){
      if(!this.valid(p))return;
      if(!p.hearing){this.flush(p);return;}
      this.pending=null;clearTimeout(p.quiet);clearTimeout(p.deadline);
      this.carry={parts:p.parts,ids:p.ids,epoch:p.epoch,echo:p.echo};p.resolve(null);
      this.carryTimer=setTimeout(()=>{this.carry=null;},CARRY_MS);
    }
    collect(text,turn,epoch,echo=''){
      let p=this.pending;
      if(p&&!this.valid(p)){this.reset();p=null;}
      if(this.carry&&this.carry.epoch!==epoch)this.reset();
      if(!p&&this.carry){
        const carry=this.carry;
        if(this.isEcho?.(text,carry.echo)){this.c.listen(epoch);return null;}
        clearTimeout(this.carryTimer);this.carry=null;
        const parts=[...carry.parts,text],joined=parts.join(' ');
        if(parts.length<=MAX_FRAGMENTS&&joined.length<=MAX_CHARS){const joinedTurn={parts,ids:carry.ids,owner:turn};this.evidence(joinedTurn,turn);return joined;}
        return text; // preserve the whole newest phrase; never silently truncate it.
      }
      if(p){
        if(this.isEcho?.(text,p.echo)){this.listen(p);this.arm(p);return null;}
        const joined=[...p.parts,text];
        if(joined.length>MAX_FRAGMENTS||joined.join(' ').length>MAX_CHARS){this.reset();return text;}
        p.parts=joined;this.evidence(p,turn);this.listen(p);this.arm(p);
        if(affirmative(text)||p.parts.length===MAX_FRAGMENTS)this.flush(p);
        return null;
      }
      const personal = this.c.io.repairConversation === 'personal';
      if (personal && !this.personal()) return text;
      const cue = personal ? personalCorrection : repairCue;
      if (!cue(text) || text.length > MAX_CHARS) return text;
      return new Promise(resolve=>{
        p={parts:[text],ids:[],owner:turn,epoch,audio:this.c.audio,echo:String(echo||'').slice(-800),resolve,hearing:false};this.pending=p;
        this.evidence(p,turn);this.listen(p);this.arm(p);p.deadline=setTimeout(()=>this.expire(p),MAX_WAIT_MS);
      });
    }
  }
  const api={VoiceRepair,repairCue,affirmative,normalize,QUIET_MS,MAX_WAIT_MS,CARRY_MS,MAX_FRAGMENTS,MAX_CHARS};
  if(typeof module!=='undefined'&&module.exports)module.exports=api;else root.AgentXVoiceRepair=api;
})(typeof window==='undefined'?globalThis:window);
