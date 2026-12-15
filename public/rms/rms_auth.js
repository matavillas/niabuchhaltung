/* Geraete-Anmeldung fuer die Restaurant-Terminals (NIA / Mata Villas).
   Jedes Geraet meldet sich einmal mit dem gemeinsamen Geraete-Zugang an.
   Danach laufen alle Datenbank-Zugriffe mit dieser Anmeldung statt mit dem
   oeffentlichen Schluessel. Die Mitarbeiter-PIN wird in der Datenbank geprueft. */
(function(){
  var SB='https://pxzdkyvndosikdmstnpp.supabase.co';
  var ANON='eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InB4emRreXZuZG9zaWtkbXN0bnBwIiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzk1NTIyNzQsImV4cCI6MjA5NTEyODI3NH0.QX1Iki-lguTfVsmyYWA9yPRtC8Qln-lMhSbCdMSdlYw';
  var STORE='rms_device_session';
  var ACC='sb-pxzdkyvndosikdmstnpp-auth-token'; // Anmeldung der Buchhaltungs-App (gleiche Adresse)
  var origFetch=window.fetch.bind(window);
  var refreshing=null, loginWait=null;

  function now(){return Math.floor(Date.now()/1000);}
  function read(k){try{return JSON.parse(localStorage.getItem(k)||'null');}catch(e){return null;}}
  function save(s){
    localStorage.setItem(STORE,JSON.stringify({
      access_token:s.access_token,refresh_token:s.refresh_token,
      expires_at:s.expires_at||(now()+(s.expires_in||3600)),
      email:(s.user&&s.user.email)||null}));
  }
  async function tokenCall(grant,body){
    var r=await origFetch(SB+'/auth/v1/token?grant_type='+grant,{method:'POST',
      headers:{'apikey':ANON,'Content-Type':'application/json'},body:JSON.stringify(body)});
    var j={};try{j=await r.json();}catch(e){}
    if(!r.ok){var err=new Error(j.error_description||j.msg||j.message||('Fehler '+r.status));err.status=r.status;throw err;}
    return j;
  }

  async function deviceToken(force){
    var s=read(STORE); if(!s||!s.access_token) return null;
    if(!force&&s.expires_at-now()>60) return s.access_token;
    if(!refreshing){
      refreshing=tokenCall('refresh_token',{refresh_token:s.refresh_token})
        .then(function(n){save(n);return n.access_token;})
        .catch(function(e){
          var cur=read(STORE);
          // Ein anderes Fenster hat inzwischen erneuert
          if(cur&&cur.refresh_token!==s.refresh_token&&cur.expires_at-now()>60) return cur.access_token;
          // Ohne Netz: alten Schluessel behalten, Anfrage scheitert dann normal
          if(!e.status) return s.access_token;
          localStorage.removeItem(STORE); return null;
        })
        .finally(function(){refreshing=null;});
    }
    return refreshing;
  }
  function accountingToken(){
    var a=read(ACC);
    if(a&&a.access_token&&a.expires_at&&a.expires_at-now()>60) return a.access_token;
    return null;
  }
  async function getToken(force){
    var t=await deviceToken(force); if(t) return t;
    t=accountingToken(); if(t) return t;
    return showLogin();
  }

  function showLogin(){
    if(loginWait) return loginWait;
    loginWait=new Promise(function(resolve){
      function build(){
        var o=document.createElement('div');
        o.id='rms-device-login';
        o.style.cssText='position:fixed;inset:0;z-index:99999;background:rgba(20,20,20,.92);display:flex;align-items:center;justify-content:center;font-family:system-ui,sans-serif';
        o.innerHTML='<form style="background:#fff;border-radius:14px;padding:24px;width:320px;max-width:90vw">'+
          '<div style="font-weight:700;font-size:18px;margin-bottom:6px">Gerät anmelden</div>'+
          '<div style="font-size:13px;color:#555;margin-bottom:14px">Einmal pro Gerät mit dem Geräte-Zugang des Restaurants.</div>'+
          '<input name="e" type="email" autocomplete="username" placeholder="E-Mail" required style="width:100%;box-sizing:border-box;padding:10px;margin-bottom:8px;border:1px solid #ccc;border-radius:8px;font-size:15px">'+
          '<input name="p" type="password" autocomplete="current-password" placeholder="Passwort" required style="width:100%;box-sizing:border-box;padding:10px;margin-bottom:10px;border:1px solid #ccc;border-radius:8px;font-size:15px">'+
          '<div class="rms-err" style="color:#b00020;font-size:13px;min-height:18px;margin-bottom:8px"></div>'+
          '<button type="submit" style="width:100%;padding:11px;border:0;border-radius:8px;background:#1f6f5c;color:#fff;font-size:15px;font-weight:600">Anmelden</button></form>';
        document.body.appendChild(o);
        var f=o.querySelector('form'),err=o.querySelector('.rms-err');
        f.addEventListener('submit',async function(ev){
          ev.preventDefault();err.textContent='';
          try{
            var s=await tokenCall('password',{email:f.e.value.trim(),password:f.p.value});
            save(s);f.p.value='';o.remove();loginWait=null;resolve(s.access_token);
          }catch(e){err.textContent='Anmeldung fehlgeschlagen: '+e.message;}
        });
      }
      if(document.body) build(); else document.addEventListener('DOMContentLoaded',build);
    });
    return loginWait;
  }

  async function withAuth(input,init,force){
    var tok=await getToken(force);
    var opt=Object.assign({},init||{});
    var h=new Headers(opt.headers||(input&&input.headers)||{});
    h.set('apikey',ANON); h.set('Authorization','Bearer '+tok);
    opt.headers=h;
    return origFetch(input,opt);
  }

  window.fetch=function(input,init){
    var url=typeof input==='string'?input:(input&&input.url)||'';
    if(url.indexOf(SB+'/rest/v1/')!==0) return origFetch(input,init);
    return withAuth(input,init,false).then(function(r){
      if(r.status!==401) return r;
      return withAuth(input,init,true); // abgelaufen: einmal erneuern und wiederholen
    });
  };

  window.RMS_AUTH={
    checkPin:async function(staffId,pin){
      var r=await window.fetch(SB+'/rest/v1/rpc/staff_pin_ok',{method:'POST',
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({p_id:Number(staffId),p_pin:String(pin)})});
      if(!r.ok) throw new Error('PIN-Prüfung nicht möglich ('+r.status+')');
      return (await r.json())===true;
    },
    logoutDevice:function(){localStorage.removeItem(STORE);location.reload();},
    deviceEmail:function(){var s=read(STORE);return s&&s.email;}
  };
})();
