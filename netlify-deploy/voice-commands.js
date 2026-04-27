/**
 * voice-commands.js  v2 – Konuşma Tabanlı
 * Ortodonti Hasta Formu - Sesli Komut Sistemi
 *
 * Çalışma prensibi:
 *  1. Sürekli dinleme (continuous = true)
 *  2. Doktorun sorusu → aktif bağlam kaydedilir
 *  3. Hastanın cevabı → bağlama göre sayı/değer çıkarılır ve form doldurulur
 *  4. Doğrudan kalıplar → soru beklenmeden de doldurulur
 */

(function () {
    'use strict';

    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
        console.warn('Bu tarayici Web Speech API desteklemiyor.');
        return;
    }

    const CONTEXT_TIMEOUT_MS = 25000;
    const MAX_HISTORY = 5;

    let recognition    = null;
    let isListening    = false;
    let activeContext  = null;
    let fillHistory    = [];
    let isHelpOpen     = false;
    let panelCollapsed = false;

    // Groq API
    // Seçenek 2'ye geçince: GROQ_PROXY_URL = 'https://sizin-sunucunuz.com/api/chat' yapın
    // GROQ_API_KEY boş bırakın, sunucu kendi key'ini kullanır
    const GROQ_PROXY_URL = ''; // Proxy URL (boşsa direkt Groq kullanılır)
    let GROQ_API_KEY = localStorage.getItem('voice-groq-key') || '';

    const GROQ_SISTEM_PROMPT = `Sen bir ortodonti kliniğinin sesli form asistanısın. Türkçe doktor-hasta konuşmalarından aşağıdaki form alanlarını dolduruyorsun.

ALANLAR:
- mevcut-plak: Hastının şu an kullandığı şeffaf plak numarası (sayı, 1-60)
- plak-gun: Bu plağı kaç gündür kullandığı (sayı, 1-14)
- onceki-seans: Önceki seansta verilen son plak numarası (sayı)
- verilecek-plak: Bu seansta verilecek plak adedi (sayı, genellikle 1-5)
- plak-degisim: Değer SADECE "7 günde bir plak değişimi yapılıyor" veya "10 günde bir plak değişimi yapılıyor"
- randevu: Değer SADECE "2 hafta sonra", "4 hafta sonra", "6 hafta sonra" veya "8 hafta sonra"
- asistan: Kontrolü yapan asistan. Değer SADECE "Zeynep", "Lara", "Rabia" veya "Hilal"
- ipr: IPR (dişler arası aşındırma) adet sayısı (sayı) veya "yok"

KURAL: Sadece metinde açıkça belirtilen alanları doldur. Tahmin etme. Belirsizse boş bırak.
DÜZELTME: "pardon", "aslında", "yanlış", "hayır" gibi düzeltme kelimeleri varsa sonraki doğru değeri al, önceki değer zaten üstune yazılacak.
Sadece JSON array döndür, başka hiçbir şey yazma.
Hiçbir alan yoksa döndür: []
Prnek çıktı: [{"field":"mevcut-plak","value":5},{"field":"plak-gun","value":3}]`;

    const ALAN_ETIKETLERI = {
        'mevcut-plak':'Mevcut plak no','plak-gun':'Plak günü',
        'onceki-seans':'Önceki seans son plak','verilecek-plak':'Verilecek plak'
    };

    async function groqAnaliz(text) {
        const kullanProxy = !!GROQ_PROXY_URL;
        if (!kullanProxy && !GROQ_API_KEY) return null;
        try {
            aiDurumGoster('⚡ Analiz...');
            const url = kullanProxy
                ? GROQ_PROXY_URL                              // Seçenek 2: kendi sunucunuz
                : 'https://api.groq.com/openai/v1/chat/completions'; // Seçenek 1: direkt Groq
            const headers = { 'Content-Type': 'application/json' };
            if (!kullanProxy) headers['Authorization'] = 'Bearer ' + GROQ_API_KEY;
            const res = await fetch(url, {
                method: 'POST',
                headers,
                body: JSON.stringify({
                    model: 'llama-3.3-70b-versatile',
                    messages: [
                        { role: 'system', content: GROQ_SISTEM_PROMPT },
                        { role: 'user',   content: text }
                    ],
                    temperature: 0,
                    max_tokens: 200
                })
            });
            if (!res.ok) { console.warn('Groq HTTP hata:', res.status); aiDurumGoster(''); return null; }
            const data = await res.json();
            const content = (data.choices[0].message.content || '').trim();
            const parsed = JSON.parse(content);
            aiDurumGoster('');
            return parsed;
        } catch(e) {
            console.warn('Groq analiz hatası:', e);
            aiDurumGoster('');
            return null;
        }
    }

    function formUygula(sonuclar) {
        if (!Array.isArray(sonuclar) || !sonuclar.length) return false;
        let doldu = false;
        for (const item of sonuclar) {
            const { field, value } = item;
            if (['mevcut-plak','plak-gun','onceki-seans','verilecek-plak'].includes(field)) {
                const n = parseInt(value);
                if (!isNaN(n) && formDoldur(field, n, ALAN_ETIKETLERI[field] || field)) doldu = true;
            } else if (field === 'plak-degisim') {
                const gun = String(value).includes('7') ? 7 : 10;
                if (formDoldurDegisim(gun)) doldu = true;
            } else if (field === 'randevu') {
                const m = String(value).match(/(\d+)/);
                if (m && formDoldurRandevu(parseInt(m[1]))) doldu = true;
            } else if (field === 'asistan') {
                if (formDoldurAsistan(value)) doldu = true;
            } else if (field === 'ipr') {
                if (value === 'yok') {
                    const btn = document.getElementById('ipr-yok-btn');
                    if (btn) { btn.click(); kaydetGecmis('ipr','Yok','IPR: Yok'); doldu = true; }
                } else {
                    const n = parseInt(value);
                    if (!isNaN(n) && iprGir(n)) { kaydetGecmis('ipr',n,'IPR: '+n+' adet'); doldu = true; }
                }
            }
        }
        return doldu;
    }

    function aiDurumGoster(mesaj) {
        const el = document.getElementById('voice-ai-status');
        if (el) el.textContent = mesaj;
    }

    const NUM_WORDS = {
        'sifir':0,'bir':1,'iki':2,'uc':3,'dort':4,'bes':5,'alti':6,'yedi':7,'sekiz':8,'dokuz':9,
        'on':10,'on bir':11,'on iki':12,'on uc':13,'on dort':14,'on bes':15,'on alti':16,
        'on yedi':17,'on sekiz':18,'on dokuz':19,'yirmi':20,'yirmi bir':21,'yirmi iki':22,
        'yirmi uc':23,'yirmi dort':24,'yirmi bes':25,'yirmi alti':26,'yirmi yedi':27,
        'yirmi sekiz':28,'yirmi dokuz':29,'otuz':30,'otuz bir':31,'otuz iki':32,'otuz uc':33,
        'otuz dort':34,'otuz bes':35,'otuz alti':36,'otuz yedi':37,'otuz sekiz':38,'otuz dokuz':39,
        'kirk':40,'kirk bir':41,'kirk iki':42,'kirk uc':43,'kirk dort':44,'kirk bes':45,
        'kirk alti':46,'kirk yedi':47,'kirk sekiz':48,'kirk dokuz':49,'elli':50,
        'elli bir':51,'elli iki':52,'elli uc':53,'elli dort':54,'elli bes':55,
        'elli alti':56,'elli yedi':57,'elli sekiz':58,'elli dokuz':59,'altmis':60,
        'yetmis':70,'seksen':80,'doksan':90
    };

    const NUM_WORDS_TR = {
        'sıfır':0,'bir':1,'iki':2,'üç':3,'dört':4,'beş':5,'altı':6,'yedi':7,'sekiz':8,'dokuz':9,
        'on':10,'on bir':11,'on iki':12,'on üç':13,'on dört':14,'on beş':15,'on altı':16,
        'on yedi':17,'on sekiz':18,'on dokuz':19,'yirmi':20,'yirmi bir':21,'yirmi iki':22,
        'yirmi üç':23,'yirmi dört':24,'yirmi beş':25,'yirmi altı':26,'yirmi yedi':27,
        'yirmi sekiz':28,'yirmi dokuz':29,'otuz':30,'otuz bir':31,'otuz iki':32,'otuz üç':33,
        'otuz dört':34,'otuz beş':35,'otuz altı':36,'otuz yedi':37,'otuz sekiz':38,'otuz dokuz':39,
        'kırk':40,'kırk bir':41,'kırk iki':42,'kırk üç':43,'kırk dört':44,'kırk beş':45,
        'kırk altı':46,'kırk yedi':47,'kırk sekiz':48,'kırk dokuz':49,'elli':50,
        'elli bir':51,'elli iki':52,'elli üç':53,'elli dört':54,'elli beş':55,
        'elli altı':56,'elli yedi':57,'elli sekiz':58,'elli dokuz':59,'altmış':60,
        'yetmiş':70,'seksen':80,'doksan':90
    };

    function normalize(t) {
        return (t || '').toLowerCase().replace(/[.,!?;:()'"""]/g,'').replace(/\s+/g,' ').trim();
    }

    // "pardon", "aslında", "hayır", "yanlış" gibi düzeltme öneklerini soy
    const DUZELTME_ONEKLERI = /^(pardon|aslında|yani|hayır|yanlış|hata yapım|düzelteyim|değill|tamam degıl|dur|bekle)\s+/;
    function duzeltmeSoy(text) {
        return text.replace(DUZELTME_ONEKLERI, '');
    }

    // "beşinci" → "beş", "yedinci" → "yedi" vb. sıralama eklerini soy
    function siralamaSoy(text) {
        return text.replace(/([a-zçğıöşü]+?)(inci|incı|uncu|üncü|nci|ncı|ncu|ncü)\b/g, '$1');
    }

    function sayiyaDonustur(text) {
        let r = text;
        const tumSozluk = Object.assign({}, NUM_WORDS_TR);
        Object.keys(tumSozluk).sort((a,b)=>b.length-a.length).forEach(k=>{
            const esc = k.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
            r = r.replace(new RegExp('\\b'+esc+'\\b','g'), tumSozluk[k]);
        });
        return r;
    }

    function ilkSayi(text) {
        const d = sayiyaDonustur(normalize(text));
        const m = d.match(/\b(\d+)\b/);
        return m ? parseInt(m[1],10) : null;
    }

    function sayiGir(key, value) {
        if (typeof numberInputs === 'undefined') return false;
        numberInputs[key] = String(value);
        const displayMap = {
            'mevcut-plak':    'mevcut-plak-display',
            'plak-gun':       'plak-gun-display',
            'onceki-seans':   'onceki-seans-display',
            'verilecek-plak': 'verilecek-plak-display'
        };
        const dispEl = document.getElementById(displayMap[key] || key+'-display');
        if (dispEl) dispEl.textContent = value;
        if (typeof updateUnifiedNumberDisplay==='function') updateUnifiedNumberDisplay(key);
        if (typeof updateNumberDisplay==='function') updateNumberDisplay();
        if (typeof updateSeffafOutput==='function') updateSeffafOutput();
        return true;
    }

    function secenekTikla(question, value) {
        const hedef = document.querySelector('.option-btn[data-question="'+question+'"][data-value="'+value+'"]');
        if (!hedef) return false;
        // Zaten seçiliyse toggle yapar — önce seçimi kaldır, sonra seç
        if (hedef.classList.contains('selected')) return true; // zaten doğru seçili, bir şey yapma
        // Başka bir seçenek seçiliyse önce onu kaldır (toggle'a düşmemek için)
        const eskiSecim = document.querySelector('.option-btn[data-question="'+question+'"].selected');
        if (eskiSecim) eskiSecim.classList.remove('selected');
        hedef.click();
        return true;
    }

    function randevuTikla(hafta) {
        const val = hafta + ' hafta sonra';
        const btn = document.querySelector('.randevu-btn.option-btn[data-value="'+val+'"]');
        if (!btn) return false;
        btn.click();
        return true;
    }

    function iprGir(sayi) {
        const input = document.getElementById('ipr-count-input');
        if (!input) return false;
        input.value = sayi;
        input.dispatchEvent(new Event('input'));
        input.dispatchEvent(new Event('change'));
        return true;
    }

    const SORU_KALIPLARI = [
        // "kaçıncı plağın kaçıncı günündeyiz" → tek soruda hem plak hem gün bekleniyor
        { pattern: /ka[cç][iı]nc[iı]\s*p[^\s]*\s*(ka[cç][iı]nc[iı]|hangi)\s*g[uü]n/, field: 'plak-ve-gun', label: 'Plak no ve günü' },
        // "kaçıncı p..." → ses tanıma "plan", "plaj" vb. yanlış okusa da yakala
        { pattern: /ka[cç][iı]nc[iı]\s*p/, field: 'mevcut-plak', label: 'Mevcut plak no' },
        { pattern: /ka[cç][iı]nc[iı]\s*g[uü]n[uü](nde|s[uü]nde|s)?|pla[ğg][iı]n(n[iı]z[iı]n)?\s*ka[cç][iı]nc[iı]\s*g[uü]n|ka[cç]\s*g[uü]n(d[uü]r|dur)?/, field: 'plak-gun', label: 'Plak günü' },
        { pattern: /ka[cç]\s*g[uü]nde\s*bir|de[ğg]i[şs]im\s*s[iı]kl[iı][ğg][iı]|ne\s*kadar(da)?\s*bir/, field: 'plak-degisim', label: 'Değişim sıklığı (7 / 10 gün)' },
        { pattern: /[oö]nceki\s*seans|ge[cç]en\s*seans|son\s*(seans|kontrol)(te|da|de)?\s*ka[cç]/, field: 'onceki-seans', label: 'Önceki seans son plak' },
        { pattern: /ka[cç]\s*(tane\s*)?plak\s*(verece[ğg]iz|verelim|verece[ğg]im|vereyim)/, field: 'verilecek-plak', label: 'Verilecek plak sayısı' },
        { pattern: /ka[cç]\s*haftaya?|ne\s*zaman\s*randevu|randevu\w*\s*ne\s*zaman/, field: 'randevu', label: 'Sonraki randevu (hafta)' },
        { pattern: /ka[cç]\s*(adet\s*)?[iı]pr|[iı]pr\s*ka[cç]/, field: 'ipr', label: 'IPR sayısı' }
    ];

    function soruTespitEt(text) {
        const n = normalize(text);
        // Öncelik: "kaçıncı g..." soru kalıplarından önce gelmeli;
        // plak-gun sorusu da "kaçıncı" ile başladığından önce onu kontrol et
        for (const k of SORU_KALIPLARI) {
            if (k.pattern.test(n)) return { field: k.field, label: k.label };
        }
        return null;
    }

    function dogrudan(text) {
        const n = normalize(text);
        const nd = sayiyaDonustur(n);
        // Sıralama ekli versiyon: "beşinci plağımın yedinci günündeyim"
        const ns = sayiyaDonustur(siralamaSoy(n));
        let m;

        // "3. plağın 5. günündeyiz" / "beşinci plağımın yedinci günündeyim" / "7 plan 6"
        // Önce sıralama eki soyulmuş versiyonu dene, sonra normal
        for (const src of [ns, nd]) {
            m = src.match(/(\d+)\s*\.?\s*(pla[ğg][iı][mn][iı]?n?|pla[ğg][iı]n[iı]?n?|plan[iı]?n?|plana|plan\u0131n)\s*(\d+)\s*\.?\s*(g[uü]n[uü](ndeyim|ndeyiz|nde|ndeydik|ndey[iı]z|nday[iı]z|ndayiz|m)?)?/);
            if (m && m[3]) {
                formDoldur('mevcut-plak', parseInt(m[1]), 'Mevcut plak no');
                formDoldur('plak-gun',    parseInt(m[3]), 'Plak günü');
                return true;
            }
        }
        // "7 plan 6" formatı: sayı + plan + sayı (gün kelimesi olmadan)
        m = nd.match(/(\d+)\s*\.?\s*plan\s*(\d+)/);
        if (m) {
            formDoldur('mevcut-plak', parseInt(m[1]), 'Mevcut plak no');
            formDoldur('plak-gun',    parseInt(m[2]), 'Plak günü');
            return true;
        }

        m = nd.match(/(\d+)\s*\.?\s*(pla[ğg][iı]mdayim|plaktayim|pla[ğg][iı]ndayim|numaral[iı]\s*plakt[ae]?yim|numaral[iı]\s*pla[ğg][iı]m)/);
        if (m) return formDoldur('mevcut-plak', parseInt(m[1]), 'Mevcut plak no');

        m = nd.match(/(\d+)\s*\.?\s*(g[uü]n[uü]m|g[uü]ndeyim|g[uü]n\s*oldu|g[uü]nd[uü]r)/);
        if (m) return formDoldur('plak-gun', parseInt(m[1]), 'Plak günü');

        // "7/10 günde bir", "7/10 günlük", "7/10 günde değiştiriyor" vb.
        if (/\b(yedi|7)\b.{0,20}(g[uü]nde(\s*bir)?|g[uü]nl[uü]k|de[ğg]i[şs]tiriy)/.test(nd)) return formDoldurDegisim(7);
        if (/\b(on|10)\b.{0,20}(g[uü]nde(\s*bir)?|g[uü]nl[uü]k|de[ğg]i[şs]tiriy)/.test(nd)) return formDoldurDegisim(10);

        m = nd.match(/(\d+)\s*hafta\s*sonra/);
        if (m) return formDoldurRandevu(parseInt(m[1]));

        // "ben Zeynep" / "ben Lara" / "ben Rabia" / "ben Hilal" → asistan seçimi
        const ASISTANLAR = [['zeynep','Zeynep'],['lara','Lara'],['rabia','Rabia'],['hilal','Hilal']];
        for (const [kucuk, dogru] of ASISTANLAR) {
            if (new RegExp('\\bben\\s*' + kucuk + '\\b').test(n)) return formDoldurAsistan(dogru);
        }

        return false;
    }

    function baglamCevapCikar(text, field) {
        const n  = normalize(text);
        const nd = sayiyaDonustur(n);

        if (field === 'plak-degisim') {
            if (/\b(yedi|7)\b/.test(nd) || /\b(yedi|7)\b.{0,20}(g[uü]nde|de[ğg]i[şs]tiriy)/.test(nd)) return formDoldurDegisim(7);
            if (/\b(on|10)\b/.test(nd)  || /\b(on|10)\b.{0,20}(g[uü]nde|de[ğg]i[şs]tiriy)/.test(nd))  return formDoldurDegisim(10);
            return false;
        }

        if (field === 'randevu') {
            const hedefler = [2,4,6,8];
            for (const h of hedefler) {
                if (new RegExp('\\b'+h+'\\b').test(nd)) return formDoldurRandevu(h);
            }
            const turkce = {'iki':2,'dort':4,'alti':6,'sekiz':8,'dört':4,'altı':6};
            for (const [k,v] of Object.entries(turkce)) {
                if (new RegExp('\\b'+k+'\\b').test(n)) return formDoldurRandevu(v);
            }
            return false;
        }

        if (field === 'ipr') {
            if (/[iı]pr\s*yok|yok/.test(n)) {
                const btn = document.getElementById('ipr-yok-btn');
                if (btn) { btn.click(); kaydetGecmis('ipr','Yok','IPR: Yok'); return true; }
            }
            const sayi = ilkSayi(text);
            if (sayi !== null) { iprGir(sayi); kaydetGecmis('ipr',sayi,'IPR: '+sayi+' adet'); return true; }
            return false;
        }

        const sayisalAlanlar = ['mevcut-plak','plak-gun','onceki-seans','verilecek-plak'];
        if (sayisalAlanlar.includes(field)) {
            const sayi = ilkSayi(text);
            if (sayi !== null) {
                const etiketler = { 'mevcut-plak':'Mevcut plak no','plak-gun':'Plak günü','onceki-seans':'Önceki seans son plak','verilecek-plak':'Verilecek plak' };
                return formDoldur(field, sayi, etiketler[field]);
            }
        }
        return false;
    }

    function formDoldur(field, value, label) {
        const ok = sayiGir(field, value);
        if (ok) { kaydetGecmis(field, value, label+': '+value); flashSection(field); return true; }
        return false;
    }

    function formDoldurDegisim(gun) {
        const val = gun===7 ? '7 günde bir plak değişimi yapılıyor' : '10 günde bir plak değişimi yapılıyor';
        const ok = secenekTikla('plak-degisim', val);
        if (ok) { kaydetGecmis('plak-degisim',gun+' gün','Değişim: '+gun+' günde bir'); return true; }
        return false;
    }

    function formDoldurRandevu(hafta) {
        if (![2,4,6,8].includes(hafta)) return false;
        const ok = randevuTikla(hafta);
        if (ok) { kaydetGecmis('randevu',hafta+' hafta','Randevu: '+hafta+' hafta sonra'); return true; }
        return false;
    }

    function formDoldurAsistan(isim) {
        const ok = secenekTikla('asistan', isim);
        if (ok) { kaydetGecmis('asistan', isim, 'Asistan: ' + isim); flashAsistan(); return true; }
        return false;
    }

    function flashAsistan() {
        const el = document.getElementById('asistan-section');
        if (!el) return;
        el.style.transition = 'background 0.3s ease';
        el.style.background = 'rgba(76,175,80,0.22)';
        setTimeout(() => { el.style.transition = 'background 1s ease'; el.style.background = ''; }, 1800);
    }

    function kaydetGecmis(field, value, label) {
        // Aynı alan için eski kayıt varsa üstune yaz, yoksa başa ekle
        const mevcutIdx = fillHistory.findIndex(h => h.field === field);
        if (mevcutIdx !== -1) fillHistory.splice(mevcutIdx, 1);
        fillHistory.unshift({ field, value, label });
        if (fillHistory.length > MAX_HISTORY) fillHistory.pop();
        updateHistoryDisplay();
    }

    function flashSection(field) {
        const idMap = { 'mevcut-plak':'mevcut-plak','plak-gun':'mevcut-gun','onceki-seans':'onceki-seans','verilecek-plak':'kac-plak' };
        const el = document.getElementById(idMap[field]);
        if (!el) return;
        el.style.transition = 'background 0.3s ease';
        el.style.background = 'rgba(76,175,80,0.22)';
        setTimeout(()=>{ el.style.transition='background 1s ease'; el.style.background=''; }, 1800);
    }

    async function segmentiIsle(text, isFinal) {
        updateCanliTranscript(text, isFinal);
        if (!isFinal) return;
        // — Groq AI aktifse önce ona gönder —
        if (GROQ_API_KEY) {
            const sonuclar = await groqAnaliz(text);
            if (sonuclar && sonuclar.length > 0) { formUygula(sonuclar); clearContext(); }
            return; // Groq aktif: boş dönse de regex’e geçme
        }

        // — Regex fallback —
        // Düzeltme önekini ("pardon", "aslında" vb.) soyarak işle
        const temizText = duzeltmeSoy(normalize(text));
        const temizFarkliysa = temizText !== normalize(text);
        const islenenText = temizFarkliysa ? temizText : text;

        // Çift bağlam aktifken doğrudan() atla → ilk sayı=plak, ikinci sayı=gün kuralı
        if (activeContext && activeContext.field === 'plak-ve-gun') {
            if (baglamCevapCikarCift(temizText)) { clearContext(); }
            return;
        }

        if (dogrudan(islenenText)) { clearContext(); return; }

        const soru = soruTespitEt(temizText);
        if (soru) {
            setBaglamContext(soru);
            if (soru.field !== 'plak-ve-gun') {
                if (baglamCevapCikar(temizText, soru.field)) clearContext();
            }
            return;
        }

        if (activeContext) {
            if (baglamCevapCikar(temizText, activeContext.field)) clearContext();
        }
    }

    // Çift bağlam (plak-ve-gun): ne derse desin ilk sayı=plak, ikinci sayı=gün
    let ciftBaglamPlak = null;
    function baglamCevapCikarCift(n) {
        const nd = sayiyaDonustur(n);
        // Metindeki tüm sayıları topla
        const sayilar = [...nd.matchAll(/\d+/g)].map(m => parseInt(m[0]));

        if (sayilar.length >= 2) {
            // Tek cümlede iki sayı: 1. = plak, 2. = gün
            formDoldur('mevcut-plak', sayilar[0], 'Mevcut plak no');
            formDoldur('plak-gun',    sayilar[1], 'Plak günü');
            ciftBaglamPlak = null;
            return true;
        }

        if (sayilar.length === 1) {
            const sayi = sayilar[0];
            if (ciftBaglamPlak === null) {
                // 1. cümle: plak no
                ciftBaglamPlak = sayi;
                formDoldur('mevcut-plak', sayi, 'Mevcut plak no');
                activeContext.label = 'Plak günü (2. sayı bekleniyor)';
                updateContextDisplay();
                return false; // bağlamı koru
            } else {
                // 2. cümle: gün no
                formDoldur('plak-gun', sayi, 'Plak günü');
                ciftBaglamPlak = null;
                return true;
            }
        }

        return false;
    }

    function setBaglamContext(ctx) {
        if (activeContext && activeContext.timeoutId) clearTimeout(activeContext.timeoutId);
        const timeoutId = setTimeout(()=>{ activeContext=null; updateContextDisplay(); }, CONTEXT_TIMEOUT_MS);
        activeContext = { field: ctx.field, label: ctx.label, timeoutId };
        updateContextDisplay();
    }

    function clearContext() {
        if (activeContext && activeContext.timeoutId) clearTimeout(activeContext.timeoutId);
        activeContext = null;
        updateContextDisplay();
    }

    function sesToggle() {
        if (isListening) { isListening=false; if(recognition) recognition.stop(); return; }
        sesBaslat();
    }

    function sesBaslat() {
        recognition = new SpeechRecognition();
        recognition.lang           = 'tr-TR';
        recognition.continuous     = true;
        recognition.interimResults = true;
        recognition.maxAlternatives = 1;

        recognition.onstart = function() {
            isListening = true;
            mikDurumGuncelle();
            updateCanliTranscript('Dinleniyor...', false);
        };

        recognition.onresult = function(e) {
            let interim = '';
            for (let i=e.resultIndex; i<e.results.length; i++) {
                if (e.results[i].isFinal) {
                    const t = e.results[i][0].transcript;
                    console.log('Ses Final:', t);
                    segmentiIsle(t, true);
                } else {
                    interim += e.results[i][0].transcript;
                }
            }
            if (interim) updateCanliTranscript(interim, false);
        };

        recognition.onerror = function(e) {
            if (e.error==='no-speech' || e.error==='aborted') return;
            if (e.error==='not-allowed') {
                alert('Mikrofon izni reddedildi!\nTarayici adres cubugundan izin verin.');
                isListening=false; mikDurumGuncelle(); return;
            }
            console.warn('Ses hatasi:', e.error);
        };

        recognition.onend = function() {
            if (isListening) {
                try { recognition.start(); } catch(err) {}
            } else {
                mikDurumGuncelle();
                updateContextDisplay();
                updateCanliTranscript('Dinleme durduruldu.', true);
            }
        };

        try { recognition.start(); } catch(e) { console.error(e); }
    }

    function geriAl() {
        if (!fillHistory.length) return;
        const last = fillHistory.shift();
        const sayisalAlanlar = ['mevcut-plak','plak-gun','onceki-seans','verilecek-plak'];
        if (sayisalAlanlar.includes(last.field) && typeof numberInputs!=='undefined') {
            numberInputs[last.field] = '';
            const dm = {'mevcut-plak':'mevcut-plak-display','plak-gun':'plak-gun-display','onceki-seans':'onceki-seans-display','verilecek-plak':'verilecek-plak-display'};
            const d = document.getElementById(dm[last.field]);
            if (d) d.textContent = '--';
            if (typeof updateUnifiedNumberDisplay==='function') updateUnifiedNumberDisplay(last.field);
            if (typeof updateNumberDisplay==='function') updateNumberDisplay();
            if (typeof updateSeffafOutput==='function') updateSeffafOutput();
        }
        updateHistoryDisplay();
    }

    let canliTranscriptEl=null, contextLabelEl=null, historyListEl=null, micBtnEl=null, panelEl=null;

    function updateCanliTranscript(text, isFinal) {
        if (!canliTranscriptEl) return;
        canliTranscriptEl.textContent = text || '';
        canliTranscriptEl.style.opacity   = isFinal ? '1' : '0.6';
        canliTranscriptEl.style.fontStyle = isFinal ? 'normal' : 'italic';
        canliTranscriptEl.style.borderLeftColor = isFinal ? '#e91e63' : '#ff9800';
    }

    function updateContextDisplay() {
        if (!contextLabelEl) return;
        if (activeContext) {
            contextLabelEl.textContent = 'Bekleniyor: ' + activeContext.label;
            contextLabelEl.style.color = '#ff9800';
        } else if (isListening) {
            contextLabelEl.textContent = 'Genel dinleme...';
            contextLabelEl.style.color = '#4caf50';
        } else {
            contextLabelEl.textContent = 'Dinleme durduruldu';
            contextLabelEl.style.color = '#9e9e9e';
        }
    }

    function updateHistoryDisplay() {
        if (!historyListEl) return;
        historyListEl.innerHTML = fillHistory.slice(0,4).map(item=>
            '<span style="background:rgba(76,175,80,0.18);border-radius:5px;padding:2px 8px;font-size:11px;white-space:nowrap;">'+item.label+'</span>'
        ).join(' ');
        const undoBtn = document.getElementById('voice-undo-btn');
        if (undoBtn) undoBtn.style.display = fillHistory.length ? 'inline-block' : 'none';
    }

    function mikDurumGuncelle() {
        if (!micBtnEl) return;
        micBtnEl.classList.toggle('dinliyor', isListening);
        micBtnEl.innerHTML = isListening ? '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="white"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>' : '🎤';
        micBtnEl.title = isListening ? 'Dinlemeyi durdur' : 'Dinlemeyi baslt';
        updateContextDisplay();
    }

    function uiOlustur() {
        const style = document.createElement('style');
        style.id = 'voice-panel-styles';
        style.textContent = `
            @keyframes micPulse {
                0%,100%{box-shadow:0 4px 20px rgba(233,30,99,0.45);transform:scale(1);}
                50%{box-shadow:0 6px 32px rgba(233,30,99,0.85);transform:scale(1.1);}
            }
            @keyframes panelSlideUp {
                from{opacity:0;transform:translateY(100%);}
                to{opacity:1;transform:translateY(0);}
            }
            #voice-panel {
                position:fixed;bottom:0;left:0;right:0;z-index:9990;
                background:var(--bg-card,#fff);
                border-top:2px solid #e91e63;
                box-shadow:0 -4px 24px rgba(0,0,0,0.15);
                animation:panelSlideUp 0.35s ease;
                transition:transform 0.3s ease;
                font-family:inherit;
            }
            #voice-panel.collapsed{transform:translateY(calc(100% - 46px));}
            #voice-panel-header {
                display:flex;align-items:center;gap:10px;padding:7px 16px;
                min-height:46px;
                background:linear-gradient(135deg,#e91e63 0%,#f06292 100%);
                color:white;cursor:pointer;user-select:none;
            }
            #voice-panel-header:hover{filter:brightness(1.06);}
            #voice-mic-main {
                width:34px;height:34px;border-radius:50%;
                border:2px solid rgba(255,255,255,0.75);
                background:rgba(255,255,255,0.2);
                color:white;font-size:17px;cursor:pointer;flex-shrink:0;
                display:flex;align-items:center;justify-content:center;
                transition:background 0.2s;
            }
            #voice-mic-main:hover{background:rgba(255,255,255,0.4);}
            #voice-mic-main.dinliyor{animation:micPulse 1s infinite;background:rgba(255,255,255,0.35);border-color:white;}
            #voice-panel-title{font-weight:700;font-size:13px;letter-spacing:0.5px;white-space:nowrap;}
            #voice-context-label{font-size:12px;font-weight:600;flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
            #voice-collapse-btn{background:none;border:none;color:white;font-size:16px;cursor:pointer;padding:4px 2px;line-height:1;flex-shrink:0;}
            #voice-panel-body{padding:10px 16px 13px;display:flex;flex-direction:column;gap:8px;}
            #voice-live-transcript {
                font-size:13px;color:var(--text-primary,#212121);min-height:20px;
                padding:7px 12px;background:var(--bg-secondary,#f5f5f5);
                border-radius:7px;border-left:3px solid #e91e63;
                word-break:break-word;transition:border-color 0.3s,opacity 0.2s;
            }
            #voice-history{display:flex;flex-wrap:wrap;gap:5px;min-height:22px;}
            #voice-bottom-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
            .vbtn{background:none;border:1.5px solid #e91e63;color:#e91e63;border-radius:6px;padding:4px 11px;font-size:11px;font-weight:600;cursor:pointer;transition:all 0.2s;white-space:nowrap;}
            .vbtn:hover{background:#e91e63;color:white;}
            .vbtn.geri{border-color:#ff9800;color:#ff9800;}
            .vbtn.geri:hover{background:#ff9800;color:white;}
            #voice-browser-hint{font-size:10px;color:var(--text-muted,#9e9e9e);margin-left:auto;}
        `;
        document.head.appendChild(style);

        const panel = document.createElement('div');
        panel.id = 'voice-panel';
        panel.innerHTML = `
            <div id="voice-panel-header">
                <button id="voice-mic-main" aria-label="Sesli komut baslt">🎤</button>
                <span id="voice-panel-title">SESLİ KOMUT</span>
                <span id="voice-context-label">Dinleme durduruldu</span>
                <button id="voice-collapse-btn" title="Kucult / Buyut">▼</button>
            </div>
            <div id="voice-panel-body">
                <div id="voice-live-transcript">Mikrofona basin, doktor-hasta konusmasini dinlemeye baslar...</div>
                <div id="voice-history"></div>
                <div id="voice-bottom-row">
                    <button class="vbtn" id="voice-help-open-btn">? Komut Rehberi</button>
                    <button class="vbtn" id="voice-settings-btn">⚙️ Groq API</button>
                    <button class="vbtn geri" id="voice-undo-btn" style="display:none;">↩ Geri Al</button>
                    <span id="voice-ai-status" style="font-size:11px;color:#ff9800;font-weight:600;"></span>
                    <span id="voice-browser-hint">Chrome / Edge onerilir</span>
                </div>
            </div>
        `;
        document.body.appendChild(panel);

        panelEl           = panel;
        canliTranscriptEl = document.getElementById('voice-live-transcript');
        contextLabelEl    = document.getElementById('voice-context-label');
        historyListEl     = document.getElementById('voice-history');
        micBtnEl          = document.getElementById('voice-mic-main');

        micBtnEl.addEventListener('click',(e)=>{e.stopPropagation();sesToggle();});

        const header  = document.getElementById('voice-panel-header');
        const colBtn  = document.getElementById('voice-collapse-btn');

        function togglePanel(e) {
            if (e.target===micBtnEl || micBtnEl.contains(e.target)) return;
            panelCollapsed = !panelCollapsed;
            panelEl.classList.toggle('collapsed', panelCollapsed);
            colBtn.textContent = panelCollapsed ? '▲' : '▼';
        }
        header.addEventListener('click', togglePanel);
        document.getElementById('voice-help-open-btn').addEventListener('click',(e)=>{e.stopPropagation();yardimGoster();});
        document.getElementById('voice-undo-btn').addEventListener('click',(e)=>{e.stopPropagation();geriAl();});
        document.getElementById('voice-settings-btn').addEventListener('click',(e)=>{e.stopPropagation();ayarlarGoster();});
        // API key aktifse butonu vurgula
        if (GROQ_API_KEY) document.getElementById('voice-settings-btn').style.background = '#e91e63';
        if (GROQ_API_KEY) document.getElementById('voice-settings-btn').style.color = 'white';
    }

    function ayarlarGoster() {
        const overlay = document.createElement('div');
        overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.65);z-index:999999;display:flex;align-items:center;justify-content:center;';
        overlay.innerHTML = `
        <div style="background:var(--bg-card,#fff);border-radius:18px;padding:26px;max-width:440px;width:93%;box-shadow:0 8px 48px rgba(0,0,0,0.35);color:var(--text-primary,#212121);">
            <h3 style="margin:0 0 14px;font-size:17px;color:#e91e63;">⚡ Groq AI Entegrasyonu</h3>
            <div style="background:#fff3e0;border-radius:8px;padding:10px 14px;margin-bottom:14px;font-size:12px;color:#e65100;line-height:1.7;">
                🔑 <strong>API anahtarı almak için:</strong><br>
                <a href="https://console.groq.com" target="_blank" style="color:#e91e63;">console.groq.com</a> → Ücretsiz kayıt → API Keys → Create Key<br>
                API anahtarı girilince yapay zeka tüm cümleleri otomatik anlar.
            </div>
            <label style="font-size:13px;font-weight:600;">Groq API Anahtarı:</label><br>
            <input id="groq-key-input" type="password" placeholder="gsk_..." value="${GROQ_API_KEY}"
                style="width:100%;margin:8px 0 16px;padding:10px 12px;border:1.5px solid #e91e63;border-radius:8px;font-size:13px;box-sizing:border-box;">
            <div style="display:flex;gap:10px;">
                <button id="groq-save-btn" style="flex:1;padding:11px;background:#e91e63;color:white;border:none;border-radius:8px;font-weight:700;font-size:14px;cursor:pointer;">Kaydet</button>
                <button id="groq-clear-btn" style="padding:11px 16px;background:#f5f5f5;border:1.5px solid #ccc;border-radius:8px;font-size:13px;cursor:pointer;">Temizle</button>
                <button id="groq-cancel-btn" style="padding:11px 16px;background:#f5f5f5;border:1.5px solid #ccc;border-radius:8px;font-size:13px;cursor:pointer;">Kapat</button>
            </div>
        </div>`;
        document.body.appendChild(overlay);
        document.getElementById('groq-save-btn').addEventListener('click', () => {
            const key = document.getElementById('groq-key-input').value.trim();
            GROQ_API_KEY = key;
            localStorage.setItem('voice-groq-key', key);
            const btn = document.getElementById('voice-settings-btn');
            if (key) { btn.style.background='#e91e63'; btn.style.color='white'; }
            else     { btn.style.background=''; btn.style.color=''; }
            overlay.remove();
        });
        document.getElementById('groq-clear-btn').addEventListener('click', () => {
            GROQ_API_KEY = ''; localStorage.removeItem('voice-groq-key');
            document.getElementById('groq-key-input').value = '';
            document.getElementById('voice-settings-btn').style.background='';
            document.getElementById('voice-settings-btn').style.color='';
        });
        document.getElementById('groq-cancel-btn').addEventListener('click', () => overlay.remove());
        overlay.addEventListener('click', (e) => { if(e.target===overlay) overlay.remove(); });

        document.body.style.paddingBottom = '155px';
    }

    function yardimGoster() {
        if (isHelpOpen) return;
        isHelpOpen = true;
        const overlay = document.createElement('div');
        overlay.id = 'voice-help-overlay';
        overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.6);z-index:999999;display:flex;align-items:center;justify-content:center;';
        overlay.innerHTML = `
        <div style="background:var(--bg-card,#fff);border-radius:18px;padding:26px;max-width:520px;width:93%;max-height:88vh;overflow-y:auto;box-shadow:0 8px 48px rgba(0,0,0,0.35);color:var(--text-primary,#212121);">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;">
                <h3 style="margin:0;font-size:17px;color:#e91e63;">🎤 Sesli Komut Rehberi v2</h3>
                <button id="vh-close" style="background:none;border:none;font-size:22px;cursor:pointer;" aria-label="Kapat">✕</button>
            </div>
            <div style="background:#fce4ec;border-radius:8px;padding:10px 14px;margin-bottom:14px;font-size:12px;color:#880e4f;line-height:1.7;">
                💡 <strong>Nasıl çalışır?</strong><br>
                Paneldeki 🎤 butonuna basın. Sistem artık <em>sürekli dinler</em>.<br>
                Doktorun sorusundan sonra hastanın cevabını otomatik çıkarır.
            </div>
            <div style="font-size:13px;line-height:2.0;">
                <strong style="color:#e91e63;">📍 Doktor sorusu → Hasta cevabı</strong><br>
                <div style="background:var(--bg-secondary,#f5f5f5);border-radius:8px;padding:10px 14px;margin:6px 0 12px;font-size:12px;line-height:2.2;">
                    ❓ "Kaçıncı plağınızdasınız?"<br>
                    ✅ Hasta: <em>"Yirmi üçüncü plağımdayım"</em> → <strong>Mevcut plak = 23</strong><br>
                    ❓ "Kaçıncı günündesiniz?"<br>
                    ✅ Hasta: <em>"Beşinci günüm"</em> → <strong>Plak günü = 5</strong><br>
                    ❓ "Kaç günde bir değiştiriyorsunuz?"<br>
                    ✅ Hasta: <em>"Yedi"</em> veya <em>"On"</em> → <strong>Değişim sıklığı ayarlanır</strong><br>
                    ❓ "Kaç plak vereceğiz?"<br>
                    ✅ <em>"İki"</em> → <strong>Verilecek plak = 2</strong>
                </div>
                <strong style="color:#e91e63;">🗣 Hastanın Doğrudan İfadeleri (Soru Beklenmez)</strong><br>
                • "23. plağımdayım" → Mevcut plak = 23<br>
                • "Beşinci günüm / 5 gündür" → Plak günü = 5<br>
                • "7 günde bir / yedi günde bir" → Değişim sıklığı<br>
                • "10 günde bir / on günde bir" → Değişim sıklığı<br>
                • "4 hafta sonra" → Randevu<br><br>
                <strong style="color:#e91e63;">⚙️ Kontroller</strong><br>
                • 🎤 Butona bas → Dinlemeye başla (tekrar bas = durdur)<br>
                • ↩ Geri Al → Son doldurmaı geri çek<br>
                • ▼/▲ → Paneli küçült / büyüt<br>
            </div>
            <button id="vh-close-btn" style="margin-top:16px;width:100%;padding:12px;background:linear-gradient(135deg,#e91e63,#f06292);color:white;border:none;border-radius:10px;cursor:pointer;font-weight:700;font-size:14px;">Kapat</button>
        </div>`;
        document.body.appendChild(overlay);
        function kapat() {
            isHelpOpen=false;
            overlay.style.opacity='0';overlay.style.transition='opacity 0.2s';
            setTimeout(()=>overlay.remove(),200);
        }
        overlay.addEventListener('click',(e)=>{if(e.target===overlay)kapat();});
        document.getElementById('vh-close').addEventListener('click',kapat);
        document.getElementById('vh-close-btn').addEventListener('click',kapat);
    }

    function init() {
        uiOlustur();
        console.log('Sesli Komut v2 - Konusma Tabanli (tr-TR) aktif');
    }

    if (document.readyState==='loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();