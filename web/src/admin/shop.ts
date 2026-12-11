import { useOutletContext } from "react-router";
import type { Tenant } from "./queries";

/** 店舗管理画面の中で、ログイン中の店舗（GET /v1/tenant）を受け取る */
export const useShop = () => useOutletContext<Tenant>();
