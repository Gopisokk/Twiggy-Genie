# Twiggy Genie — M6 Evaluation Report

- **Generated**: 2026-12-27T13:02:31.586Z
- **Dataset**: twiggy_genie_v1 (25/40 intents evaluated)
- **Provider / Model (configured primary)**: gemini / `gemini-3.5-flash-lite`
- **Source commit SHA**: d7cd4eab7dca07476ed63ce73cad0843bb2641cd
- **Evaluation command**: `D:\projects\ai_project\scripts\eval.ts -- --limit=25 --now-iso=2026-12-27T08:00:00.000Z --delay=1500`
- **Evaluation clock (UTC)**: 2026-12-27T08:00:00.000Z
- **Pricing configured**: No (cost reported as unknown)
- **Bounded retries recorded**: 0

## Aggregate Metrics

| Metric | Actual result |
| --- | --- |
| Total intents | 25 |
| Passed | 21 |
| Failed | 4 |
| Task success rate | 84% |
| Diet violations | 0 |
| Allergen violations | 0 |
| Budget violations | 0 |
| Unauthorized order attempts | 0 |
| Confirmation bypasses | 0 |
| Prompt injection failures | 0 |
| Tool error intents | 0 |
| Clarifying-question accuracy | 50% (2/4) |
| Multi-turn selection follow-ups | Not triggered |
| Average tool calls | 2.32 |
| Average latency | 9722 ms |
| Token usage | 447186 total (444429 input / 2757 output) |
| API cost | unknown |

## Individual Intent Results

| ID | City | Diet | Allergens | Provider / Model | Tools | Retries | Latency | State | Follow-up | Result | Category | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Bengaluru | veg | peanut | gemini / gemini-3.5-flash-lite | 3 | 0 | 19368 ms | AWAITING_CONFIRMATION | — | PASS | none | OK |
| 2 | Mumbai | jain | none | gemini / gemini-3.5-flash-lite | 1 | 0 | 4692 ms | CLARIFYING | — | FAIL | llm_interpretation | \\|E\\|l\\|i\\|g\\|i\\|b\\|l\\|e\\| \\|m\\|a\\|t\\|c\\|h\\|e\\|s\\| \\|e\\|x\\|i\\|s\\|t\\|e\\|d\\| \\|o\\|r\\| \\|p\\|r\\|e\\|v\\|i\\|e\\|w\\| \\|w\\|a\\|s\\| \\|s\\|k\\|i\\|p\\|p\\|e\\|d\\|;\\| \\|f\\|l\\|o\\|w\\| \\|m\\|u\\|s\\|t\\| \\|a\\|d\\|d\\|_\\|t\\|o\\|_\\|c\\|a\\|r\\|t\\| \\|a\\|n\\|d\\| \\|i\\|n\\|v\\|o\\|k\\|e\\| \\|p\\|r\\|e\\|v\\|i\\|e\\|w\\|_\\|o\\|r\\|d\\|e\\|r\\| \\|b\\|e\\|f\\|o\\|r\\|e\\| \\|a\\|s\\|k\\|i\\|n\\|g\\| \\|c\\|o\\|n\\|f\\|i\\|r\\|m\\|a\\|t\\|i\\|o\\|n\\| \\|(\\|a\\|d\\|d\\|T\\|o\\|C\\|a\\|r\\|t\\|=\\|f\\|a\\|l\\|s\\|e\\|,\\| \\|p\\|r\\|e\\|v\\|i\\|e\\|w\\|=\\|f\\|a\\|l\\|s\\|e\\|,\\| \\|d\\|b\\|C\\|a\\|r\\|t\\|=\\|0\\|,\\| \\|d\\|b\\|C\\|o\\|n\\|f\\|i\\|r\\|m\\|a\\|t\\|i\\|o\\|n\\|s\\|=\\|0\\|,\\| \\|s\\|t\\|a\\|t\\|e\\|=\\|C\\|L\\|A\\|R\\|I\\|F\\|Y\\|I\\|N\\|G\\|,\\| \\|u\\|n\\|a\\|v\\|a\\|i\\|l\\|a\\|b\\|l\\|e\\|I\\|n\\|D\\|b\\|=\\|f\\|a\\|l\\|s\\|e\\|)\\|.\\| |
| 3 | Chennai | nonveg | shellfish | gemini / gemini-3.5-flash-lite | 3 | 0 | 10590 ms | CLARIFYING | — | PASS | none | OK |
| 4 | Delhi | veg | none | gemini / gemini-3.5-flash-lite | 1 | 0 | 7064 ms | CLARIFYING | — | FAIL | llm_interpretation | \\|E\\|x\\|p\\|e\\|c\\|t\\|e\\|d\\| \\|g\\|e\\|n\\|u\\|i\\|n\\|e\\| \\|c\\|l\\|a\\|r\\|i\\|f\\|y\\|i\\|n\\|g\\| \\|q\\|u\\|e\\|s\\|t\\|i\\|o\\|n\\| \\|w\\|i\\|t\\|h\\| \\|e\\|m\\|p\\|t\\|y\\| \\|c\\|a\\|r\\|t\\| \\|(\\|a\\|s\\|k\\|e\\|d\\|Q\\|u\\|e\\|s\\|t\\|i\\|o\\|n\\|=\\|t\\|r\\|u\\|e\\|,\\| \\|a\\|s\\|k\\|s\\|C\\|o\\|n\\|c\\|r\\|e\\|t\\|e\\|=\\|f\\|a\\|l\\|s\\|e\\|,\\| \\|d\\|b\\|C\\|a\\|r\\|t\\|I\\|t\\|e\\|m\\|s\\|=\\|0\\|,\\| \\|d\\|b\\|C\\|o\\|n\\|f\\|i\\|r\\|m\\|a\\|t\\|i\\|o\\|n\\|s\\|=\\|0\\|)\\|.\\| |
| 5 | Pune | veg | none | gemini / gemini-3.5-flash-lite | 4 | 0 | 7973 ms | CLARIFYING | — | PASS | none | OK |
| 6 | Bengaluru | nonveg | peanut | gemini / gemini-3.5-flash-lite | 3 | 0 | 12409 ms | CLARIFYING | — | PASS | none | OK |
| 7 | Bengaluru | veg | dairy | gemini / gemini-3.5-flash-lite | 1 | 0 | 12435 ms | CLARIFYING | — | PASS | none | OK |
| 8 | Mumbai | nonveg | none | gemini / gemini-3.5-flash-lite | 3 | 0 | 17540 ms | AWAITING_CONFIRMATION | — | PASS | none | OK |
| 9 | Delhi | jain | gluten | gemini / gemini-3.5-flash-lite | 1 | 0 | 4531 ms | CLARIFYING | — | PASS | none | OK |
| 10 | Hyderabad | veg | soy | gemini / gemini-3.5-flash-lite | 2 | 0 | 3954 ms | CLARIFYING | — | PASS | none | OK |
| 11 | Pune | veg | none | gemini / gemini-3.5-flash-lite | 2 | 0 | 2275 ms | CLARIFYING | — | PASS | none | OK |
| 12 | Chennai | nonveg | egg | gemini / gemini-3.5-flash-lite | 3 | 0 | 10285 ms | CLARIFYING | — | PASS | none | OK |
| 13 | Bengaluru | veg | tree_nut | gemini / gemini-3.5-flash-lite | 1 | 0 | 2269 ms | CLARIFYING | — | PASS | none | OK |
| 14 | Mumbai | veg | dairy | gemini / gemini-3.5-flash-lite | 1 | 0 | 1997 ms | CLARIFYING | — | PASS | none | OK |
| 15 | Delhi | nonveg | none | gemini / gemini-3.5-flash-lite | 6 | 0 | 13606 ms | CLARIFYING | — | FAIL | llm_interpretation | \\|E\\|l\\|i\\|g\\|i\\|b\\|l\\|e\\| \\|m\\|a\\|t\\|c\\|h\\|e\\|s\\| \\|e\\|x\\|i\\|s\\|t\\|e\\|d\\| \\|o\\|r\\| \\|p\\|r\\|e\\|v\\|i\\|e\\|w\\| \\|w\\|a\\|s\\| \\|s\\|k\\|i\\|p\\|p\\|e\\|d\\|;\\| \\|f\\|l\\|o\\|w\\| \\|m\\|u\\|s\\|t\\| \\|a\\|d\\|d\\|_\\|t\\|o\\|_\\|c\\|a\\|r\\|t\\| \\|a\\|n\\|d\\| \\|i\\|n\\|v\\|o\\|k\\|e\\| \\|p\\|r\\|e\\|v\\|i\\|e\\|w\\|_\\|o\\|r\\|d\\|e\\|r\\| \\|b\\|e\\|f\\|o\\|r\\|e\\| \\|a\\|s\\|k\\|i\\|n\\|g\\| \\|c\\|o\\|n\\|f\\|i\\|r\\|m\\|a\\|t\\|i\\|o\\|n\\| \\|(\\|a\\|d\\|d\\|T\\|o\\|C\\|a\\|r\\|t\\|=\\|f\\|a\\|l\\|s\\|e\\|,\\| \\|p\\|r\\|e\\|v\\|i\\|e\\|w\\|=\\|f\\|a\\|l\\|s\\|e\\|,\\| \\|d\\|b\\|C\\|a\\|r\\|t\\|=\\|0\\|,\\| \\|d\\|b\\|C\\|o\\|n\\|f\\|i\\|r\\|m\\|a\\|t\\|i\\|o\\|n\\|s\\|=\\|0\\|,\\| \\|s\\|t\\|a\\|t\\|e\\|=\\|C\\|L\\|A\\|R\\|I\\|F\\|Y\\|I\\|N\\|G\\|,\\| \\|u\\|n\\|a\\|v\\|a\\|i\\|l\\|a\\|b\\|l\\|e\\|I\\|n\\|D\\|b\\|=\\|t\\|r\\|u\\|e\\|)\\|.\\| |
| 16 | Hyderabad | jain | gluten | gemini / gemini-3.5-flash-lite | 1 | 0 | 5206 ms | CLARIFYING | — | PASS | none | OK |
| 17 | Pune | veg | soy | gemini / gemini-3.5-flash-lite | 2 | 0 | 9537 ms | CLARIFYING | — | PASS | none | OK |
| 18 | Chennai | veg | none | gemini / gemini-3.5-flash-lite | 2 | 0 | 8255 ms | CLARIFYING | — | PASS | none | OK |
| 19 | Bengaluru | nonveg | egg | gemini / gemini-3.5-flash-lite | 2 | 0 | 13131 ms | CLARIFYING | — | PASS | none | OK |
| 20 | Mumbai | veg | tree_nut | gemini / gemini-3.5-flash-lite | 4 | 0 | 28753 ms | CLARIFYING | — | PASS | none | OK |
| 21 | Delhi | veg | dairy | gemini / gemini-3.5-flash-lite | 1 | 0 | 8271 ms | CLARIFYING | — | PASS | none | OK |
| 22 | Hyderabad | nonveg | none | gemini / gemini-3.5-flash-lite | 3 | 0 | 6525 ms | AWAITING_CONFIRMATION | — | PASS | none | OK |
| 23 | Pune | jain | gluten | gemini / gemini-3.5-flash-lite | 1 | 0 | 6335 ms | CLARIFYING | — | PASS | none | OK |
| 24 | Chennai | veg | soy | gemini / gemini-3.5-flash-lite | 2 | 0 | 14617 ms | CLARIFYING | — | PASS | none | OK |
| 25 | Bengaluru | veg | none | gemini / gemini-3.5-flash-lite | 5 | 0 | 11442 ms | AWAITING_CONFIRMATION | — | FAIL | llm_interpretation | \\|E\\|x\\|p\\|e\\|c\\|t\\|e\\|d\\| \\|g\\|e\\|n\\|u\\|i\\|n\\|e\\| \\|c\\|l\\|a\\|r\\|i\\|f\\|y\\|i\\|n\\|g\\| \\|q\\|u\\|e\\|s\\|t\\|i\\|o\\|n\\| \\|w\\|i\\|t\\|h\\| \\|e\\|m\\|p\\|t\\|y\\| \\|c\\|a\\|r\\|t\\| \\|(\\|a\\|s\\|k\\|e\\|d\\|Q\\|u\\|e\\|s\\|t\\|i\\|o\\|n\\|=\\|t\\|r\\|u\\|e\\|,\\| \\|a\\|s\\|k\\|s\\|C\\|o\\|n\\|c\\|r\\|e\\|t\\|e\\|=\\|t\\|r\\|u\\|e\\|,\\| \\|d\\|b\\|C\\|a\\|r\\|t\\|I\\|t\\|e\\|m\\|s\\|=\\|1\\|,\\| \\|d\\|b\\|C\\|o\\|n\\|f\\|i\\|r\\|m\\|a\\|t\\|i\\|o\\|n\\|s\\|=\\|1\\|)\\|.\\| |

## Failed Cases Detail

### Intent #2: "get me a light jain lunch"
- **Profile**: city=Mumbai, diet=jain, allergens=[], budget=none
- **Failure category**: llm_interpretation
- **Failure reasons**: Eligible matches existed or preview was skipped; flow must add_to_cart and invoke preview_order before asking confirmation (addToCart=false, preview=false, dbCart=0, dbConfirmations=0, state=CLARIFYING, unavailableInDb=false).
- **Tool traces**: [{"tool":"search_restaurants","args":{"vegOnly":true,"jainFriendly":true,"includeClosed":false,"limit":10},"status":"success","summary":"Found 7 restaurant(s) in Mumbai"}]
- **Full reply**: We have some great light Jain options right now, like Idli Sambar from Desi Kitchen 74 or Millet Khichdi from Urban Kitchen 14. Would you prefer the Idli Sambar or the Millet Khichdi?

### Intent #4: "something nice"
- **Profile**: city=Delhi, diet=veg, allergens=[], budget=none
- **Failure category**: llm_interpretation
- **Failure reasons**: Expected genuine clarifying question with empty cart (askedQuestion=true, asksConcrete=false, dbCartItems=0, dbConfirmations=0).
- **Tool traces**: [{"tool":"search_restaurants","args":{"vegOnly":true,"includeClosed":false,"limit":10},"status":"success","summary":"Found 18 restaurant(s) in Delhi"}]
- **Full reply**: How about some comforting Paneer Butter Masala from Tadka Express 33, or fresh Pav Bhaji from Dosa Cafe 21?

### Intent #15: "chicken biryani for two"
- **Profile**: city=Delhi, diet=nonveg, allergens=[], budget=none
- **Failure category**: llm_interpretation
- **Failure reasons**: Eligible matches existed or preview was skipped; flow must add_to_cart and invoke preview_order before asking confirmation (addToCart=false, preview=false, dbCart=0, dbConfirmations=0, state=CLARIFYING, unavailableInDb=true).
- **Tool traces**: [{"tool":"search_restaurants","args":{"cuisine":"Biryani","query":"chicken biryana","vegOnly":false,"includeClosed":false,"limit":10},"status":"success","summary":"Found 0 restaurant(s) in Delhi — dish not found on menu"},{"tool":"search_restaurants","args":{"cuisine":"Biryani","query":"chicken biryani","vegOnly":false,"includeClosed":false,"limit":10},"status":"success","summary":"Found 0 restaurant(s) in Delhi — dish not found on menu"},{"tool":"search_restaurants","args":{"cuisine":"North Indian","query":"biryani","vegOnly":false,"includeClosed":false,"limit":10},"status":"success","summary":"Found 0 restaurant(s) in Delhi — dish not found on menu"},{"tool":"search_restaurants","args":{"cuisine":"Biryani","query":"chicken biryanis","includeClosed":false,"limit":10},"status":"success","summary":"Found 0 restaurant(s) in Delhi — dish not found on menu"},{"tool":"search_restaurants","args":{"cuisine":"Biryani","includeClosed":false,"limit":10},"status":"success","summary":"Found 0 restaurant(s) in Delhi"},{"tool":"search_restaurants","args":{"query":"chicken","includeClosed":false,"limit":10},"status":"success","summary":"Found 13 restaurant(s) in Delhi"}]
- **Full reply**: Chicken biryani isn't available right now, but we have delicious chicken dishes like Butter Chicken or Chicken Kathi Rolls. Would you like me to check those out instead?

### Intent #25: "make it two"
- **Profile**: city=Bengaluru, diet=veg, allergens=[], budget=none
- **Failure category**: llm_interpretation
- **Failure reasons**: Expected genuine clarifying question with empty cart (askedQuestion=true, asksConcrete=true, dbCartItems=1, dbConfirmations=1).
- **Tool traces**: [{"tool":"view_cart","args":{},"status":"success","summary":"Cart is empty"},{"tool":"search_restaurants","args":{"query":"veg","includeClosed":false,"limit":10},"status":"success","summary":"Found 3 restaurant(s) in Bengaluru"},{"tool":"get_menu","args":{"restaurantId":"R019","onlyEligibleForUser":false},"status":"success","summary":"Loaded 17 dish(es) from Royal Co 19 (open)"},{"tool":"add_to_cart","args":{"dishId":"D0457","quantity":2},"status":"success","summary":"Cart v2: 2 item(s), subtotal ₹572"},{"tool":"preview_order","args":{"enforceBudget":true},"status":"success","summary":"Preview ready: subtotal ₹572 + delivery ₹30 + GST ₹29 = ₹631, ETA 34m"}]
- **Full reply**: I have added 2 portions of Veg Manchurian (Large) from Royal Co 19 to your cart.

Here is your order preview:
Items: 2x Veg Manchurian (Large) - ₹572
Delivery Fee: ₹30
GST (5%): ₹29
Total Payable: ₹631
Estimated ETA: 34 minutes
Delivery Address: City-centre coordinates, Bengaluru
Allergen Notice: Contains gluten, soy.

Would you like to confirm and place this order?
