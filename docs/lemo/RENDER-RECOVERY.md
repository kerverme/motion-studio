# กู้ฉาก Lemo และเลือกสมองเขียนฉาก

## งาน “คนชื่อทีในไทยมีกี่คน แล้วชลบุรีล่ะ?”

งานต้นทางคือ `aebf8d89-f0e1-420f-923a-0b761225ab52` งานซ่อมคือ `978923dd-328b-49c3-975d-84b9dd7571aa` งานลูกอาจมี ledger ว่าง เพราะการจอง `meet` เป็นของต้นทางใน `creative_cache` เวลารอ 300 วินาทีบอกเพียงว่าควรตรวจคำขอนั้น

หลังนำรุ่นนี้ขึ้นระบบ ให้เปิดร่างของงานซ่อม แล้วกด **ซ่อมต่อจากจุดที่บันทึกไว้** ขั้นตรวจอ่าน checkpoint ของเสียงและ timeline เทียบ source กับ fingerprint ของงานที่จองฉากนั้น แล้วตรวจ storage และสถานะ executor ขั้นนี้เรียกเฉพาะ GET และอ่านไฟล์ สามารถคืนไฟล์จาก archive ที่ตรวจแล้วและบันทึกผลตรวจในฐานข้อมูลได้

เมื่อตรวจงานภายใต้งบผลิตใหม่ $0 ผู้ดูแลที่ล็อกอิน Studio ใช้ `POST /app/api/creative/jobs/<job-id>/inspect` แล้วอ่านผลที่ `GET /app/api/creative/jobs/<job-id>` ได้ ปลายทางนี้เข้าเฉพาะคิวตรวจไฟล์ แม้ร่างจะมีใบอนุมัติเก่าอยู่ เมื่อสถานะเป็น `awaiting_approval` ให้เก็บใบราคาไว้ให้เจ้าของตรวจ

| สิ่งที่ตรวจพบ | สิ่งที่ทำใน Studio |
| --- | --- |
| Executor ยืนยันว่า operation ID และ hash ตรงกันและยังทำงาน | รอ แล้วกดตรวจคำขอเดิมอีกครั้ง |
| พบ archive หรือผลลัพธ์ครบ | ตรวจ MP4, codec, ขนาด, จำนวนเฟรม, ภาพตัวอย่างและรายการไฟล์ก่อนนำกลับมาใช้ |
| ยืนยันว่าโปรเซสจบ ไม่มีไฟล์ และ sandbox ถูกทำลาย | ดูใบราคาของฉากที่เหลือ เลือกใช้ source เดิมของ `meet` หรือขอราคาเขียนฉากนั้นใหม่ |
| การเชื่อมต่อหลุด ไฟล์ไม่ครบ หรือหาหลักฐานการหยุดไม่ได้ | เปิด “ข้อมูลสำหรับตรวจ executor” เก็บ job ID, call ID, request hash, source key และ renderer image ไว้ตรวจต่อ การจองเดิมยังอยู่ |
| งานอื่นอนุมัติซ่อมคำขอนี้ไว้แล้ว | เปิดงานซ่อมที่ระบุเพื่อดูผล |
| สมองตอบโค้ดที่ใช้ไม่ได้ครบทั้งสองครั้งที่อนุมัติ (ถูกตัด ปฏิเสธ หรือไม่ผ่านการตรวจ) | ใบราคาแสดงเหตุผลของแต่ละฉาก และขอวงเงินเขียนใหม่ฉากละ 1 ครั้ง |
| คำขอเขียนฉากไม่ได้รับคำตอบ และไม่มีงานใดรอคำตอบนั้นแล้ว | ใบราคาบอกจำนวนคำขอที่อาจถูกคิดเงินไปแล้ว การยืนยันคือการส่งคำขอใหม่ คำขอเดิมยังอยู่ใน ledger |
| ผู้ให้บริการไม่รับคำขอ เช่น คีย์ผิดหรือเครดิตหมด | ไม่มีค่าใช้จ่ายจากคำขอนั้น แก้บัญชีผู้ให้บริการหรือเลือกสมองอื่นในใบราคา แล้วยืนยัน |

ใบราคาจะแยกฉากที่ใช้ซ้ำ ฉากที่ต้องเขียน ฉากที่ต้องเรนเดอร์ และการประกอบคลิป เมื่อราคาเฉพาะหน่วยยังตรวจไม่ได้ หน้าจอจะแสดงสถานะราคาและวงเงินที่ขออนุมัติ ค่าใช้จ่ายจริงของรอบก่อนยังอยู่ใน ledger ต้นทาง เจ้าของจึงเห็นได้ทั้งสองรอบ กดยืนยันวงเงินเมื่อพร้อมผลิต การเปลี่ยนสมองหรือเลือกเขียนฉากที่หยุดแล้วใหม่จะออกใบราคาฉบับใหม่

### ตรวจงานก่อนมีระบบ receipt

ตัว executor เดิมไม่มี operation ID ที่เรียกย้อนหลังได้ ให้เทียบ call ID, request hash, ช่วงเวลา, source และ executor instance กับบันทึกจริงของ Railway ถ้าพบไฟล์ ให้ใช้การตรวจไฟล์ใน Studio ก่อน สำหรับงานที่ไม่มีไฟล์ ต้องมีหลักฐานอิสระสองรายการที่โยงกลับไปยังการเรียกครั้งเดียวกัน

1. ฝ่ายดูแลตรวจบันทึก Railway ยืนยันว่า sandbox ที่รับงานนั้นถูกทำลายแล้ว
2. ฝ่ายดูแลตรวจบันทึกจาก entrypoint หรือ audit ของ output ยืนยันว่า sandbox ดังกล่าวจบโดยไม่มี archive การที่ไม่พบวัตถุใน bucket อย่างเดียวอาจเกิดจากการส่งไฟล์ขาดช่วง

เมื่อยืนยันทั้งสองรายการได้ ให้ผู้ดูแลที่มีสิทธิ์ฐานข้อมูลและ bucket นำเข้าหลักฐานจากสภาพแวดล้อมของ lemo-worker ด้วย `python -m lemo_worker.attest_executor reviewed-evidence.json` จากนั้นใช้ปุ่มตรวจงานเดิมอีกครั้ง คำสั่งนี้บันทึกหลักฐานให้การจองเดียว ใช้ค่าจริงจาก Studio และลิงก์ audit ถาวรที่ไม่มีข้อมูลรับรอง ตามรูปแบบนี้

```json
{
  "job_id": "<งานต้นทางที่เป็นเจ้าของ reservation>",
  "call_id": "<creative_calls.id>",
  "render_request": {
    "identity": "<scene digest>", "attempt": 0,
    "source_key": "<key ที่จองไว้>", "renderer_image": "<ค่า image ในคำขอเดิม>"
  },
  "termination": {
    "call_id": "<call ID เดียวกัน>", "sandbox_id": "<Railway sandbox ID>",
    "state": "destroyed", "reference": "<HTTPS URL ของหลักฐานการทำลาย>"
  },
  "output_audit": {
    "call_id": "<call ID เดียวกัน>", "sandbox_id": "<Railway sandbox ID เดียวกัน>",
    "state": "no_output", "reference": "<HTTPS URL ของหลักฐานการตรวจ output>"
  }
}
```

ผู้ดูแลเป็นผู้ตรวจหลักฐานประวัติของ Railway ตัวนำเข้าตรวจเจ้าของการจอง, hash, source และ bucket การพิมพ์ข้อความ timeout หรือการคาดเดา sandbox ID ใช้แทนหลักฐานไม่ได้ หากเชื่อมโยงประวัติดังกล่าวไม่ได้ ให้คงสถานะรอตรวจไว้

## Railway Variables

| Service | Variables | ใช้ทำอะไร |
| --- | --- | --- |
| `lemo-worker` | `OPENAI_API_KEY`, `GEMINI_API_KEY`, `ANTHROPIC_API_KEY` | ตั้งเฉพาะผู้ให้บริการที่จะใช้เขียนฉาก OpenAI เป็นค่าเริ่มต้น `LEMO_CODE_MAX_OUTPUT_TOKENS` ใช้กับทั้งสาม provider ระดับ `xhigh` และ `max` ของ OpenAI กับ Claude ได้เพดานอย่างน้อย 40,000 และ 64,000 โทเค็น ส่วน Gemini ได้ 32,000 |
| `lemo-worker` | `BUCKET*`, `LEMO_EXECUTOR_URL`, `LEMO_EXECUTOR_TOKEN`, `LEMO_EXECUTOR_CA_PEM`, `LEMO_SANDBOX_IMAGE` | ใช้การเชื่อมต่อเดิมของ coordinator เพื่อเก็บไฟล์และตรวจ authenticated executor |
| `motion-api` | `OPENAI_API_KEY`, `GEMINI_API_KEY`, `ANTHROPIC_API_KEY` | อ่าน Models API ตามบัญชี ควรอ้างอิง Railway shared variable เดียวกับ worker หน้าจอจะตรวจด้วยว่า worker ตั้งคีย์นั้นแล้ว |
| `motion-api` | `LEMO_WORKER_HEALTH_URL` | ค่าเริ่มต้น `http://lemo-worker.railway.internal:8080/health` กำหนด URL นี้หาก private hostname หรือพอร์ตต่างออกไป |
| `motion-api` | `MOTION_LLM_PROVIDER`, `MOTION_LLM_MODEL` | คุมโมเดลวางบทตามเดิม เมื่อมีทั้งคีย์ OpenAI และ Claude ค่าเริ่มต้นของ planner เป็น OpenAI |
| `motion-api` | `MOTION_CREATIVE_RATES_JSON` | ใช้เรตที่ตรวจสอบแล้วพร้อม `source`, `checked_at` และ `valid_until` หากมี ตั้ง coding ตามชื่อ model ที่ตรงกัน สำหรับราคาซ่อมรายฉากใช้ `scene_render` ของ `canvas2d` หน่วย `scene` และ composition ของ `ffmpeg` หน่วย `job` |
| `lemo-render-executor` | `LEMO_RECEIPT_BUCKET_ORIGIN` | HTTPS origin ที่ตรงกับ host ของ presigned PUT สำหรับ artifact bucket รวมชื่อ bucket ใน host เมื่อใช้ virtual-hosted addressing ตัวอย่างรูปแบบ `https://<bucket>.<storage-host>` |

ผู้ให้บริการ OpenAI ใช้ Responses API และยังอ่านผลจาก response ID เดิมได้ Gemini ใช้ streamGenerateContent ส่วน Claude ใช้ Messages API แบบ streaming ทั้งสองบันทึกใบเสร็จและจำนวนโทเค็นทันทีที่ผู้ให้บริการเริ่มตอบ ทั้งสามใช้ schema ของฉากและรูปอ้างอิงชุดเดียวกัน สำหรับ Gemini ตระกูลใหม่ที่ Models API ระบุเพียงวิธี generateContent ระบบอ่าน model card ทางการเพื่อยืนยันว่ารับภาพและส่ง structured output แบบข้อความได้ ปุ่มอัปเดตโมเดลตรวจรายชื่อด้วย GET บัญชีที่ไม่มีคีย์หรือไม่มีสิทธิ์โมเดลนั้นจะเห็นสถานะในหน้าตั้งค่า [Anthropic Models API](https://platform.claude.com/docs/en/api/models/list) · [Google Models API](https://ai.google.dev/api/models) · [Gemini model cards](https://aistudio.google.com/docs/models)

## การนำรุ่นเข้าระบบภายหลังรีวิว

ใช้ migration `052_lemo_render_recovery.sql` ก่อนเปิด worker รุ่นใหม่ อัปเดต private Railway Function จาก `lemo-worker/sandbox/railway-controller.ts` ด้วยขั้นตอนปกติของโครงการ ตั้ง origin ของ bucket แล้วจึงอัปเดต lemo-worker และ motion-api งานผลิตใหม่และการซ่อมที่ต้องเรนเดอร์จะตรวจว่าทั้ง worker และ Function รองรับ receipt ก่อนเรียกผู้ให้บริการ ตัว renderer ใน sandbox ใช้ image และ checkpoint ที่อนุมัติไว้เดิม ข้อมูลสำหรับ PUT ถูกจำกัดเป็นสองวัตถุของการจองครั้งเดียว และอยู่เฉพาะที่ controller

ก่อนทดสอบแบบมีค่าใช้จ่าย ให้ตรวจหน้า Lemo ว่าเห็น provider ที่ตั้งค่าทั้งสอง service และอัปเดตรายชื่อได้ จากนั้นทดสอบขั้นตรวจงานเดิมก่อน เจ้าของเป็นผู้กดยืนยันราคาเมื่อจะเริ่มเขียนหรือเรนเดอร์จริง


การตรวจสุขภาพหลังปล่อยรุ่นใช้ `/health` ของทั้งสาม service ตรวจ log ว่า worker ดึงคิวสำเร็จ และตรวจหน้าเลือกสมองพร้อมผล `GET /app/api/creative/scene-models` ฝั่ง Function ใช้เครือข่าย private และตรวจ source ที่ Railway คืนกับไฟล์ใน commit ที่ปล่อย การเรียก `/ready` จะเปิด Sandbox จริง

หากต้องย้อนรุ่น ให้คืน motion-api แล้วจึง lemo-worker ไปยัง SHA ที่จดไว้ก่อนปล่อย ตามด้วยคืน source เดิมของ Function ใช้การ deploy ทีละ service เก็บ migration 052, ledger, ใบอนุมัติ และไฟล์ใน bucket เพื่อให้งานที่เริ่มไปแล้วตรวจต่อได้
