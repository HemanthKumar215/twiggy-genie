// Hindi script in, the same words in Latin letters out: "मुझे मूंगफली से एलर्जी है" becomes
// "mujhe peanut se allergy hai", which search and Genie's parser read like any Hinglish message.
// A word that isn't in the table stays as it is, so the parser can tell that it missed something.

const TABLE = `
मुझे mujhe मुझको mujhe मैं main मेरा mera मेरी meri मेरे mere हमें hume हम hum उसे usko उसको usko को ko का ka की ki के ke से se में mein पर par
और aur या ya है hai हैं hain हूं hoon था tha कुछ kuch कोई koi यह yeh ये yeh वो woh वह woh भी bhi सब sab सबसे sabse बहुत bahut अच्छा accha वाला wala वाली wali
एक ek दो do तीन teen चार char पांच paanch छह chhe छे chhe सात saat आठ aath नौ nau दस das प्लेट plate
चाहिए chahiye चाहिये chahiye दे de दीजिए dijiye दीजिये dijiye देना dena भेजो bhejo भेज bhej मंगाओ mangao मंगवाओ mangao लाओ lao कर kar करो karo करना karna खाना khana खाने khane खाता khata खाती khati खाते khate खाया khaya खिलाओ khilao हटा hata निकाल nikal
आज aaj कल kal अभी abhi जल्दी jaldi बाद baad सुबह subah दोपहर dopahar शाम shaam रात raat मिनट minutes रुपये rupees रुपए rupees रुपया rupees अंदर andar तक tak कम kam ज्यादा zyada
क्या kya कब kab कहां kahan कौन kaun कितना kitna कितने kitne कितनी kitni कैसा kaisa आएगा aayega
सौ sau हजार hazaar डेढ dedh ढाई dhai साढे saadhe बीस bees तीस tees चालीस chalis पचास pachas आधा aadha आधे aadhe घंटा ghanta घंटे ghante नीचे neeche बजट budget लोग log लोगों logon लिए liye लिये liye
हां haan जी ji ठीक theek बिल्कुल bilkul पक्का pakka नहीं nahi नही nahi ना nahi मत mat रहने rehne बिना bina रुको wait धन्यवाद dhanyavaad शुक्रिया shukriya नमस्ते namaste नमस्कार namaskar
प्लीज please कृपया please ऑर्डर order आर्डर order कन्फर्म confirm कैंसिल cancel कैंसल cancel मेनू menu मेन्यू menu रेस्टोरेंट restaurant कार्ट cart फ्री free
तीखा teekha तीखी teekha तीखे teekha चटपटा chatpata चटपटी chatpata मसालेदार masaledar स्पाइसी spicy मीठा meetha मीठी meetha मीठे meetha मिठाई mithai हल्का halka हल्की halka सस्ता sasta सस्ती sasta सस्ते sasta खट्टा khatta कुरकुरा kurkura गरम garam हेल्दी healthy
नाश्ता nashta नाश्ते nashta लंच lunch डिनर dinner भूख bhook पेट pet खराब kharab दर्द dard बीमार bimar तबीयत tabiyat बारिश baarish घर ghar जैसा jaisa दोस्त dost
शाकाहारी shakahari वेज veg मांसाहारी non_veg नॉनवेज non_veg जैन jain वीगन vegan चाइनीज chinese साउथ south नॉर्थ north इंडियन indian डेजर्ट dessert
एलर्जी allergy अलर्जी allergy एलर्जिक allergic मूंगफली peanut मुंगफली peanut दूध milk दही curd घी ghee मक्खन butter मलाई cream गेहूं wheat मैदा maida सोया soya बादाम almond काजू cashew अखरोट walnut पिस्ता pistachio मेवा nuts मेवे nuts लैक्टोज lactose ग्लूटेन gluten तिल sesame सरसों mustard नारियल coconut मशरूम mushroom प्याज onion लहसुन garlic
डोसा dosa दोसा dosa मसाला masala मैसूर mysore इडली idli सांभर sambar सांबर sambar साम्बर sambar वडा vada मेदु medu मेदू medu रवा rava उपमा upma नींबू lemon लेमन lemon चावल rice राइस rice मंचूरियन manchurian चिली chilli पनीर paneer शेजवान schezwan फ्राइड fried नूडल्स noodles हक्का hakka
बिरयानी biryani चिकन chicken मुर्गा chicken मटन mutton हैदराबादी hyderabadi दम dum अंडा egg अंडे egg अण्डा egg पाव pav भाजी bhaji पानी pani पूरी puri पुरी puri गोलगप्पे pani_puri दाबेली dabeli भेल bhel काठी kathi रोल roll चाट chaat टिक्का tikka सलाद salad खिचडी khichdi
रसमलाई rasmalai कस्टर्ड custard चिक्की chikki गुलाब gulab जामुन jamun ब्राउनी brownie जीरा jeera छोले chole भटूरे bhature भटूरा bhature दाल dal मखनी makhani आलू aloo पराठा paratha परांठा paratha रोगन rogan जोश josh बटर butter कढाई kadai कडाही kadai थाली thali मछली fish फिश fish केकडा crab झींगा prawn करी curry
पिज्जा pizza बर्गर burger समोसा samosa समोसे samosa रोटी roti नान naan चाय chai लस्सी lassi केक cake जलेबी jalebi मोमो momo मोमोज momos
`;

/** Two spellings of the same word look the same after this: no nukta (ड़ → ड), one kind of nasal mark. */
const plain = (s: string) => s.normalize('NFC').replace(/[\u093c\u200c\u200d]/g, '').replace(/\u0901/g, '\u0902');

const WORDS = new Map<string, string>();
const cells = plain(TABLE).trim().split(/\s+/);
for (let i = 0; i < cells.length; i += 2) WORDS.set(cells[i]!, cells[i + 1]!.replace(/_/g, ' '));

/** The same text with every Hindi word it knows in Latin letters, and Hindi digits as 0-9. */
export function fromHindi(text: string): string {
  if (!/[\u0900-\u097f]/.test(text)) return text;
  return plain(text)
    .replace(/[\u0966-\u096f]/g, (d) => String(d.charCodeAt(0) - 0x966))
    .replace(/[\u0964\u0965]/g, '.')
    .replace(/[\u0900-\u0963\u0970-\u097f]+/g, (w) => WORDS.get(w) ?? w);
}
