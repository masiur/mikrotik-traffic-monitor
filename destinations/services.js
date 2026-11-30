// Which domains count as which service. Matching is by domain suffix:
// "api.openai.com" matches "openai.com". Services win over sites, sites win over raw domains.
// Verify the list against names you actually see in the dashboard and add the CDN names
// that show up there (e.g. claudeusercontent.com, oaistatic.com).

const SERVICES = {
  "Claude": ["claude.ai", "claude.com", "anthropic.com", "claudeusercontent.com"],
  "ChatGPT / OpenAI": ["openai.com", "chatgpt.com", "oaistatic.com", "oaiusercontent.com"],
  "Cursor": ["cursor.com", "cursor.sh", "cursorapi.com"],
};

// Hand-picked approximation of the popular-sites list. Replace with the Tranco top-100 export
// (https://tranco-list.eu) when you want the exact list.
const TOP_SITES = [
  "google.com", "youtube.com", "facebook.com", "instagram.com", "whatsapp.com", "x.com",
  "twitter.com", "wikipedia.org", "reddit.com", "amazon.com", "yahoo.com", "bing.com",
  "microsoft.com", "live.com", "office.com", "linkedin.com", "netflix.com", "tiktok.com",
  "twitch.tv", "zoom.us", "discord.com", "github.com", "stackoverflow.com", "apple.com",
  "icloud.com", "cloudflare.com", "bbc.co.uk", "cnn.com", "nytimes.com", "espn.com",
  "imdb.com", "pinterest.com", "ebay.com", "walmart.com", "paypal.com", "spotify.com",
  "dropbox.com", "notion.so", "slack.com", "telegram.org", "medium.com", "quora.com",
  "etsy.com", "booking.com", "airbnb.com", "tripadvisor.com", "weather.com", "zillow.com",
  "indeed.com", "craigslist.org", "adobe.com", "salesforce.com", "shopify.com", "stripe.com",
  "samsung.com", "hulu.com", "disneyplus.com", "primevideo.com", "roblox.com",
  "epicgames.com", "steampowered.com", "nvidia.com", "intel.com", "amd.com", "dell.com",
  "hp.com", "lenovo.com", "oracle.com", "ibm.com", "vimeo.com", "soundcloud.com",
  "canva.com", "figma.com", "trello.com", "atlassian.com", "asana.com", "hubspot.com",
  "wordpress.com", "wix.com", "squarespace.com", "godaddy.com", "digitalocean.com",
  "vercel.com", "netlify.com", "npmjs.com", "pypi.org", "docker.com", "kaggle.com",
  "coursera.org", "udemy.com", "duolingo.com", "accuweather.com", "msn.com",
  "aliexpress.com", "alibaba.com", "temu.com", "shein.com", "baidu.com", "bilibili.com",
  "vk.com", "naver.com", "zhihu.com", "yandex.ru",
];

// Networks (ASNs) owned outright by a service: any IP in them counts as that service even when
// SNI and DNS gave no name. Only add ASNs the company uses for itself, never a shared CDN.
const SERVICE_ASNS = {
  "Claude": [399358], // ANTHROPIC - Anthropic, PBC
};

module.exports = { SERVICES, TOP_SITES, SERVICE_ASNS };
