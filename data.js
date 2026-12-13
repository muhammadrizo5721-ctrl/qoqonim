// Qo'qonim — boshlang'ich ma'lumotlar (seed)
// type: post = GAI post, patrol = patrul, radar = radar/kamera, check = tekshiruv
// Vaqtlar ushbu fayl ochilgan paytga nisbatan hisoblanadi (daqiqalarda).
const now = Date.now();
const minutesAgo = m => now - m * 60000;

window.SEED_REPORTS = [
  { id:"seed1", type:"post",   title:"Amir Temur ko‘chasi — GAI post", lat:40.5342, lng:70.9368, note:"Qo‘qon markaziga kirishda doimiy post. Hujjatlar tekshirilmoqda.", time:minutesAgo(18), confirms:24, mine:false },
  { id:"seed2", type:"radar",  title:"Navoiy ko‘chasi — radar", lat:40.5306, lng:70.9492, note:"45 km/soat chegarasi, kamera bilan kuzatuv bor.", time:minutesAgo(42), confirms:17, mine:false },
  { id:"seed3", type:"patrol", title:"Mustaqillik ko‘chasi — patrul", lat:40.5234, lng:70.9518, note:"Patrul mashinasi ko‘cha bo‘ylab harakatlanmoqda.", time:minutesAgo(9), confirms:31, mine:false },
  { id:"seed4", type:"check",  title:"O‘zbekiston ko‘chasi — tekshiruv", lat:40.5138, lng:70.9635, note:"Shahar janubiy kirishida mashinalar to‘xtatilyapti.", time:minutesAgo(55), confirms:12, mine:false },
  { id:"seed5", type:"post",   title:"Toshkent yo‘li — shimoliy kirish posti", lat:40.5528, lng:70.9385, note:"Shaharga kirish/chiqishda blokpost.", time:minutesAgo(70), confirms:9, mine:false },
  { id:"seed6", type:"radar",  title:"Muqimiy ko‘chasi — kamera", lat:40.5261, lng:70.9401, note:"Tezlik kamerasi o‘rnatilgan.", time:minutesAgo(130), confirms:14, mine:false },
  { id:"seed7", type:"patrol", title:"Turkiston ko‘chasi — patrul", lat:40.5398, lng:70.9296, note:"Ikki patrul mashinasi navbatchilikda.", time:minutesAgo(25), confirms:8, mine:false },
  { id:"seed8", type:"check",  title:"Farg‘ona yo‘li — tekshiruv", lat:40.5175, lng:70.9270, note:"Alkogol tekshiruvi o‘tkazilayotgani xabar qilindi.", time:minutesAgo(160), confirms:6, mine:false },
  { id:"seed9", type:"post",   title:"Qo‘qon temir yo‘l vokzali yonida post", lat:40.5198, lng:70.9562, note:"Vokzal oldida GAI post.", time:minutesAgo(240), confirms:5, mine:false },
  { id:"seed10", type:"radar", title:"Cholpon ko‘chasi — radar", lat:40.5355, lng:70.9608, note:"Yangi o‘rnatilgan radar haqida xabar.", time:minutesAgo(300), confirms:11, mine:false },
  { id:"seed11", type:"patrol", title:"Xo‘jaobod — patrul", lat:40.5450, lng:70.9455, note:"Patrul hudud bo‘ylab harakatda.", time:minutesAgo(48), confirms:4, mine:false },
  { id:"seed12", type:"check", title:"Shaharsazlik bozori atrofi — tekshiruv", lat:40.5318, lng:70.9335, note:"Bozor atrofida mashinalar to‘xtatilmoqda.", time:minutesAgo(95), confirms:7, mine:false },
];
