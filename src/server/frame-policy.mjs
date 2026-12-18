// Desktop uses dsh-app://app. The browser host may also declare its loopback origin.
export function frameAncestors(origin) {
  const sources=["'self'"];
  if(URL.canParse(origin)){
    const url=new URL(origin);
    if(['http:','https:'].includes(url.protocol)&&['127.0.0.1','localhost','[::1]'].includes(url.hostname)){
      sources.push(url.origin);
    }
  }
  return [...sources,'dsh-app:'].join(' ');
}

export const FRAME_ANCESTORS=frameAncestors(process.env.CYTISUS_FRAME_ANCESTOR);
