import { requireOptionalNativeModule } from "expo";

type Native = { isAvailable(): boolean; translate(text: string): Promise<void> };

export default requireOptionalNativeModule<Native>("TelevoTranslate");
