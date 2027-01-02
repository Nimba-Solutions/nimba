export const styles = `
:root{font:15px/1.5 system-ui,sans-serif;color:#132b43;--line:#d2dfeb;--accent:#086ac1;--muted:#475f77}
*{box-sizing:border-box}
body{margin:0;display:flex;flex-direction:column;height:100dvh;background:white}
header,nav,.bar,.zoom,.legend,dialog>div:first-child{display:flex;align-items:center;gap:10px}
header{background:#102e4e;color:white;padding:16px 26px}
header b{font-size:20px;letter-spacing:-.6px}
h1,h2,h3{margin:0}
h1{font-size:17px;font-weight:500;border-left:1px solid #587089;margin-left:8px;padding-left:18px}
#counts{margin-left:auto;color:#c0d8ed;font-size:14px}
#partial{background:#fff2ca;color:#743e05;padding:8px 24px}
nav{padding:14px 24px;border-bottom:1px solid var(--line);flex-wrap:wrap}
button,select,input{padding:8px 13px;background:white;color:#154a78;border:1px solid #b6cadc;border-radius:7px;font-family:inherit;font-size:14px;font-weight:550;min-height:38px}
button,select{cursor:pointer}
button:disabled{opacity:.48;cursor:default}
button:enabled:hover,select:hover{background:#ebf6ff;border-color:#73afe6}
:focus-visible{outline:3px solid #009fd2;outline-offset:1px}
#find,aside>button{color:white;background:var(--accent);border-color:transparent}
#find:hover,aside>button:hover{background:#09529a}
kbd{padding:1px 5px;border-radius:4px;border:1px solid #90caf9;margin-left:24px}
#reset,.zoom{margin-left:auto}
main{display:grid;grid-template-columns:minmax(0,1fr) clamp(285px,25%,405px);flex:1;min-height:385px}
section{display:flex;flex-direction:column;min-height:0;background:radial-gradient(#d6e3ef 1px,transparent 1px) 0 0/18px 18px,#f5f9fd}
.legend{justify-content:space-between;padding:15px 24px 4px;color:#395e7c;font-size:13px}
.legend span{color:#367fbc;font-size:22px}
#map{flex:1;min-height:0;width:100%;touch-action:none;cursor:grab;user-select:none}
#map:active{cursor:grabbing}
#map:focus-visible{outline-offset:-3px}
.node,.edge{cursor:pointer}
.node rect{fill:white;stroke:#97b7d4;stroke-width:1.2}
.node text{fill:#14355b;font-size:15px;font-weight:650}
.node .meta{font-size:12px;fill:#526e89;font-weight:500}
.center rect{fill:#10538c;stroke:#10538c}
.center text{fill:white}
.center .meta{fill:#ceedff}
.uncertain rect{fill:#fff7e3;stroke:#bb6a11;stroke-dasharray:5 3}
.uncertain .meta{fill:#80410d}
.node:focus{outline:none}
.node.selected rect,.node:hover rect,.node:focus-visible rect{stroke:#01867d;stroke-width:3;stroke-dasharray:none}
.edge{fill:none;stroke:#688fb6;stroke-width:2}
.edge.uncertain{stroke-dasharray:5 3;stroke:#b77b2b}
.edge:hover{stroke:#01867d;stroke-width:3}
.edge .hit{stroke:transparent;stroke-width:14}
.bar{padding:12px 18px;font-size:13px;color:var(--muted)}
.bar button{font-size:18px;min-width:38px;padding:4px}
#fit{font-size:14px}
aside{background:white;padding:24px;border-left:1px solid var(--line);overflow:auto;overflow-wrap:anywhere}
small{display:block;font-size:13px;color:#00685f;font-weight:650}
h2{margin:5px 0 16px;font-size:21px;line-height:1.25;letter-spacing:-.45px}
h3{font-size:16px;margin-top:24px;margin-bottom:12px}
p{font-size:14px;color:var(--muted)}
aside>p:first-child{margin:0 0 16px;border-bottom:1px solid var(--line);padding-bottom:16px}
code{display:block;background:#edf4fa;padding:9px;border-radius:5px;font-size:13px;margin:8px 0;user-select:all}
article{padding:12px 0;border-top:1px solid var(--line)}
article small{text-transform:capitalize}
article strong{display:block;margin-top:4px}
footer{border-top:1px solid var(--line);font-size:13px;padding:10px 24px;color:var(--muted)}
dialog{width:min(550px,94vw);padding:20px;border:none;border-radius:14px;color:inherit;box-shadow:0 12px 50px #08233a36}
dialog::backdrop{background:#06234278}
dialog>div:first-child{justify-content:space-between;margin-bottom:14px}
dialog h2{margin:0}
input{width:100%;font-size:16px}
#results{max-height:48vh;overflow:auto}
#results p{overflow-wrap:anywhere;border-top:1px solid var(--line);margin:0;padding:12px 0}
#categories:not([hidden]){display:flex;flex-wrap:wrap;gap:5px;margin:0 0 14px}
#categories button{font-size:13px;padding:5px 9px;min-height:34px}
#categories [aria-pressed=true]{background:#104f82;color:white}
.range{display:flex;align-items:center;justify-content:space-between;gap:4px}
#paging button{font-size:13px;padding:5px}
#results button{width:100%;text-align:left;overflow-wrap:anywhere;border:none;border-top:1px solid var(--line);border-radius:0;padding:10px}
#results button:focus-visible{outline-offset:-2px}
@media(max-width:980px){
  body{height:auto}
  main{display:block}
  section{height:clamp(390px,56dvh,620px)}
  aside{border-top:1px solid var(--line);border-left:none}
  #counts{font-size:12px}
}
@media(max-width:680px){
  header{padding:12px;flex-wrap:wrap;gap:5px}
  header b{font-size:17px}
  header svg{width:26px;height:26px}
  h1{font-size:15px;padding-left:10px}
  #counts{width:100%;margin-left:32px}
  nav{padding:10px;gap:6px}
  #find{flex:1 0 100%}
  nav:has(#plan:not([hidden])) #find,#plan{flex:1 0 calc(50% - 3px)}
  nav:has(#plan:not([hidden])) kbd{display:none}
  nav button,select{font-size:13px;padding:5px;flex:1;min-width:0}
  #resolution{flex:1.5}
  #reset{flex:none}
  .legend span{display:none}
  .bar,.zoom{gap:5px}
  .bar{padding:8px;font-size:12px}
  .bar button{min-width:34px}
  aside{padding:16px}
}
`
