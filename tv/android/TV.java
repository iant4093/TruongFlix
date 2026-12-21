package app.truongflix.tv;

import android.app.Activity;
import android.graphics.Color;
import android.net.Uri;
import android.os.*;
import android.text.InputType;
import android.view.*;
import android.widget.*;
import java.io.*;
import java.net.*;
import java.util.*;
import java.util.concurrent.*;
import org.json.*;

public final class TV extends Activity {
    private final ExecutorService work=Executors.newSingleThreadExecutor();
    private final Handler main=new Handler(Looper.getMainLooper());
    private String host="",auth="",key="";
    private int profile,position,epoch;
    private JSONArray profiles,titles;
    private JSONObject stream,playing;
    private VideoView video;
    private LinearLayout column;
    private TextView message;
    private Runnable previous;
    private long tick;

    @Override public void onCreate(Bundle state){
        super.onCreate(state);
        host=getPreferences(0).getString("server","");
        login();
    }
    private int px(int value){return (int)(value*getResources().getDisplayMetrics().density);}
    private TextView text(String s,int size){
        TextView v=new TextView(this);
        v.setTextColor(Color.WHITE);
        v.setText(s);v.setTextSize(size);
        v.setPadding(0,0,0,px(10));column.addView(v);return v;
    }
    private void screen(String name,Runnable back){
        epoch++;previous=back;
        column=new LinearLayout(this);column.setOrientation(LinearLayout.VERTICAL);
        column.setBackgroundColor(0xff141414);column.setPadding(px(54),px(28),px(54),px(20));
        setContentView(column);
        text("TRUONGFLIX",18).setTextColor(0xffff3644);
        text(name,26);message=text("",14);
    }
    private EditText input(String hint,boolean secret){
        EditText field=new EditText(this);field.setSingleLine(true);field.setHint(hint);
        field.setInputType(secret?InputType.TYPE_CLASS_NUMBER|InputType.TYPE_NUMBER_VARIATION_PASSWORD:InputType.TYPE_CLASS_TEXT|InputType.TYPE_TEXT_VARIATION_URI);
        column.addView(field);return field;
    }
    private void button(String name,Runnable run){
        Button b=new Button(this);b.setText(name);b.setOnClickListener(v->run.run());column.addView(b);
    }
    private void login(){
        auth="";key="";screen("Connect to your server",null);
        message.setText("Use HTTPS or a trusted home network.");
        EditText server=input("http://computer.local:8732",false);server.setText(host);
        EditText code=input("Access code",true);
        button("Connect",()->{
            host=server.getText().toString().trim().replaceAll("/+$","");
            Uri address=Uri.parse(host);
            if(address.getHost()==null||!("https".equals(address.getScheme())||"http".equals(address.getScheme()))||address.getUserInfo()!=null){message.setText("Enter the full server address.");return;}
            request("/login",object("code",code.getText().toString()),v->{
                auth=((JSONObject)v).optString("token");
                getPreferences(0).edit().putString("server",host).apply();
                request("/profiles",null,r->{profiles=(JSONArray)r;viewers();});
            });
        });
    }
    interface Result {void accept(Object value);}
    interface Pick {void select(int index);}
    private void list(ArrayList<String> labels,int selected,Pick action){
        if(labels.isEmpty()){message.setText("No titles in this library.");return;}
        ListView view=new ListView(this);
        view.setAdapter(new ArrayAdapter<String>(this,android.R.layout.simple_list_item_1,labels){
            @Override public View getView(int n,View reuse,ViewGroup root){
                TextView label=(TextView)super.getView(n,reuse,root);
                label.setTextColor(Color.WHITE);label.setTextSize(20);return label;
            }
        });
        view.setSelector(new android.graphics.drawable.ColorDrawable(0xffb20710));
        view.setOnItemClickListener((parent,v,n,id)->action.select(n));
        column.addView(view);view.requestFocus();view.setSelection(selected);
    }
    private void viewers(){
        screen("Who’s watching?",this::login);
        ArrayList<String> labels=new ArrayList<>();
        for(int i=0;i<profiles.length();i++)labels.add(profiles.optJSONObject(i).optString("name"));
        list(labels,0,n->{
            JSONObject viewer=profiles.optJSONObject(n);profile=viewer.optInt("id");key="";position=0;
            if(viewer.optBoolean("locked")){
                screen(viewer.optString("name"),this::viewers);
                EditText pin=input("PIN",true);
                button("Unlock",()->request("/unlock",object("profile",profile,"pin",pin.getText().toString()),v->{key=((JSONObject)v).optString("key");load();}));
            }else load();
        });
    }
    private String query(){return "?profile="+profile+"&key="+Uri.encode(key);}
    private void load(){
        request("/library"+query(),null,v->{titles=((JSONObject)v).optJSONArray("all");library();});
    }
    private void library(){
        screen("Library",this::viewers);
        ArrayList<String> names=new ArrayList<>();
        for(int i=0;i<titles.length();i++){
            JSONObject t=titles.optJSONObject(i);
            names.add(t.optString("title")+(t.isNull("year")?"":"    "+t.optString("year"))+("tv".equals(t.optString("kind"))?"    Series":""));
        }
        list(names,position,n->{
            position=n;
            request("/title"+query()+"&item="+Uri.encode(titles.optJSONObject(n).optString("key")),null,v->detail((JSONObject)v));
        });
    }
    private void detail(JSONObject data){
        screen(data.optJSONObject("item").optString("title"),this::library);
        JSONObject suggested=data.optJSONObject("play");
        JSONArray episodes=data.optJSONArray("episodes");
        ArrayList<String> choices=new ArrayList<>();
        if(suggested==null){message.setText("No playable file.");return;}
        choices.add((suggested.optDouble("resume",0)>0?"Resume":"Play")+"    "+suggested.optString("label"));
        for(int i=0;i<episodes.length();i++){
            JSONObject e=episodes.optJSONObject(i);
            choices.add("S"+e.optInt("season")+" E"+e.optInt("episode")+"    "+e.optString("title"));
        }
        list(choices,0,n->{
            JSONObject item=n==0?suggested:episodes.optJSONObject(n-1);
            String type=item.optString("type","episode");
            int id=item.optInt("id");
            request("/play",object("profile",profile,"key",key,"type",type,"id",id,"formats",new JSONArray().put("mp4:h264:aac")),s->start((JSONObject)s,object("type",type,"id",id)));
        });
    }
    private void start(JSONObject data,JSONObject item){
        epoch++;stream=data;playing=item;
        video=new VideoView(this);setContentView(video);
        MediaController controls=new MediaController(this);
        controls.setAnchorView(video);video.setMediaController(controls);
        video.setOnPreparedListener(mp->{
            if(video==null)return;
            video.seekTo((int)(1000*(stream.optDouble("start",0)-stream.optDouble("offset",0))));
            video.start();tick=SystemClock.elapsedRealtime();main.postDelayed(progress,8000);
        });
        video.setOnCompletionListener(mp->finishVideo());
        video.setOnErrorListener((mp,a,b)->{finishVideo();message.setText("Cannot play this video.");return true;});
        video.setVideoURI(Uri.parse(host+data.optString("url")));video.requestFocus();
    }
    private final Runnable progress=new Runnable(){
        @Override public void run(){if(video!=null){report();main.postDelayed(this,8000);}}
    };
    private void report(){
        long now=SystemClock.elapsedRealtime();
        JSONObject payload=object("profile",profile,"key",key,"token",stream.optString("token"),"type",playing.optString("type"),"id",playing.optInt("id"),
            "time",video.getCurrentPosition()/1000.0+stream.optDouble("offset",0),"duration",Math.max(video.getDuration()/1000.0,stream.optDouble("duration",0)),
            "watched",video.isPlaying()?Math.min((now-tick)/1000,10):0);
        tick=now;
        request("/progress",payload,v->{if(!((JSONObject)v).isNull("blocked"))finishVideo();});
    }
    private void finishVideo(){
        if(video==null)return;
        main.removeCallbacks(progress);report();
        request("/stop",object("token",stream.optString("token")),null);
        video.stopPlayback();video=null;stream=null;
        library();
    }
    @Override public void onBackPressed(){if(video!=null)finishVideo();else if(previous!=null)previous.run();else finish();}
    @Override public boolean onKeyDown(int key,KeyEvent event){
        if(video!=null&&(key==KeyEvent.KEYCODE_BUTTON_A||key==KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE||key==KeyEvent.KEYCODE_DPAD_CENTER)){if(video.isPlaying())video.pause();else video.start();return true;}
        if(key==KeyEvent.KEYCODE_BUTTON_B){onBackPressed();return true;}
        return super.onKeyDown(key,event);
    }
    @Override protected void onPause(){super.onPause();if(video!=null){report();video.pause();}}
    @Override protected void onDestroy(){epoch++;main.removeCallbacks(progress);if(stream!=null)request("/stop",object("token",stream.optString("token")),null);work.shutdown();super.onDestroy();}
    private static JSONObject object(Object... pairs){
        JSONObject out=new JSONObject();
        try{for(int i=0;i<pairs.length;i+=2)out.put((String)pairs[i],pairs[i+1]);}catch(JSONException e){throw new IllegalArgumentException(e);}
        return out;
    }
    private void request(String route,JSONObject payload,Result result){
        final int version=epoch;
        final String server=host,bearer=auth;
        work.execute(()->{
            HttpURLConnection c=null;
            try{
                c=(HttpURLConnection)new URL(server+"/api"+route).openConnection();
                c.setInstanceFollowRedirects(false);c.setConnectTimeout(8000);c.setReadTimeout(35000);
                c.setRequestProperty("X-TF-Token",bearer);c.setRequestProperty("User-Agent","TruongFlix Android TV");
                if(payload!=null){
                    c.setDoOutput(true);c.setRequestProperty("Content-Type","application/json");
                    try(OutputStream out=c.getOutputStream()){out.write(payload.toString().getBytes("UTF-8"));}
                }
                if(c.getResponseCode()!=200)throw new IOException("Request failed ("+c.getResponseCode()+"). Check access or reconnect.");
                StringBuilder body=new StringBuilder();
                try(BufferedReader reader=new BufferedReader(new InputStreamReader(c.getInputStream(),"UTF-8"))){
                    String line;while((line=reader.readLine())!=null)body.append(line);
                }
                Object value=new JSONTokener(body.toString()).nextValue();
                if(result!=null)main.post(()->{if(version==epoch&&!isDestroyed())result.accept(value);});
            }catch(Exception e){main.post(()->{if(version==epoch&&result!=null){if(video!=null)finishVideo();message.setText("Could not reach the server or access this title. Check your address and code.");}});}
            finally{if(c!=null)c.disconnect();}
        });
    }
}
