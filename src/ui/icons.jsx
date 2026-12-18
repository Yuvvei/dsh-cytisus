import React from 'react';
import cytisusLogo from './assets/cytisus-logo.svg';
const paths={
 file:<><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M8 13h8M8 17h6"/></>,
 plus:<path d="M12 5v14M5 12h14"/>,
 search:<><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4.5 4.5"/></>,
 undo:<><path d="m8 4-5 5 5 5M3 9h11a6 6 0 0 1 0 12h-3"/></>,
 export:<><path d="M12 15V3m-4 4 4-4 4 4M5 11v9h14v-9"/></>,
 link:<><path d="m10 13 4-4M8 16l-1 1a4 4 0 0 1-6-6l4-4a4 4 0 0 1 6 0m2 1 1-1a4 4 0 0 1 6 6l-4 4a4 4 0 0 1-6 0" transform="translate(1 0)"/></>,
 chevron:<path d="m6 9 6 6 6-6"/>,
 close:<path d="m6 6 12 12M18 6 6 18"/>,
 check:<path d="m5 12 4 4L19 6"/>,
 info:<><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7v.01"/></>,
 history:<><path d="M3 11a9 9 0 1 1 2 7M3 4v7h7M12 7v5l3 2"/></>,
 trash:<><path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7"/></>,
 folder:<path d="M3 7V4h6l3 3h9v13H3z"/>,
 tag:<><path d="M3 3h8l10 10-8 8L3 11z"/><circle cx="7.5" cy="7.5" r=".8"/></>,
 copy:<><rect x="8" y="8" width="13" height="13" rx="2"/><path d="M16 8V3H3v13h5"/></>,
 edit:<><path d="m16 3 5 5-12 12H4v-5zM13 6l5 5"/></>,
 more:<><circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/></>,
 chart:<><path d="M4 20V10M10 20V4M16 20v-7M22 20V7"/></>,
 user:<><circle cx="12" cy="8" r="3.6"/><path d="M4.5 20a7.5 7.5 0 0 1 15 0"/></>,
 model:<><circle cx="12" cy="12" r="3.4"/><path d="M12 3v3M12 18v3M4.2 7.5l2.6 1.5M17.2 15l2.6 1.5M4.2 16.5l2.6-1.5M17.2 9l2.6-1.5"/></>,
};
export function Icon({name,size=18,...props}){return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...props}>{paths[name]||paths.file}</svg>}
export function Brand(){return <img src={cytisusLogo} width="36" height="36" alt="" aria-hidden="true" style={{display:'block',flexShrink:0,width:46.8,height:46.8}}/>}
