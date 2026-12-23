sub rememberDevice()
    task = createObject("roSGNode","Request")
    task.route = "device"
    task.host = m.host
    task.serverId = m.serverId
    task.profileId = m.profile.id
    task.body = formatJson({audioDelay:m.audioDelay,quality:m.deviceQuality})
    m.deviceWriter = task
    task.control = "RUN"
end sub

function qualityLabel(value as object) as string
    if value.res = "original" then return "Original"
    label = value.res + "p"
    if value.res = "2160" then label = "4K"
    if value.level <> invalid then label += "    ·    " + ucase(left(value.level,1)) + mid(value.level,2)
    return label
end function

function hasPlaybackSettings() as boolean
    if not m.roomGuest or m.stream.quality <> invalid then return true
    if m.library.menus = true and m.stream.renderedSpeed <> invalid then return true
    return m.stream.chapters <> invalid and m.stream.chapters.count() > 0
end function

sub playbackSettings(cursor = 1 as integer)
    beginPlaybackMenu("Playback settings")
    if m.stream.chapters <> invalid and m.stream.chapters.count() > 0
        addOption("Chapters    ·    "+m.stream.chapters.count().toStr(),{kind:"chapters"})
    end if
    if m.library.menus = true and m.stream.renderedSpeed <> invalid
        addOption("Speed    ·    "+m.mediaRate.toStr()+"×",{kind:"speed"})
    end if
    if not m.roomGuest
        timer = "Off"
        if m.sleep <> invalid
            if m.sleep.atEnd then timer = "End of title" else timer = m.sleep.minutes.toStr()+" min"
        end if
        addOption("Sleep timer    ·    "+timer,{kind:"timers"})
    end if
    if m.stream.quality <> invalid then addOption("Quality    ·    "+qualityLabel(m.stream.quality),{kind:"quality"})
    showPlaybackMenu(cursor)
end sub

sub chapterOptions()
    beginPlaybackMenu("Chapters", "settings")
    position = snapshot().time
    cursor = 1
    for i = 0 to m.stream.chapters.count()-1
        if m.stream.chapters[i].time <= position + 0.5 then cursor = i+1
    end for
    for each chapter in m.stream.chapters
        addOption(clockText(chapter.time)+"    "+chapter.title,{kind:"seek",time:chapter.time},cursor=m.actions.count())
    end for
    showPlaybackMenu(cursor)
end sub

sub videoQualities(cursor as integer)
    beginPlaybackMenu("Playback quality", "settings")
    if m.library.menus = true
        if m.forProfile then scope = "Profile" else scope = "This TV"
        addOption("Save to    ·    "+scope,{kind:"qualityScope"})
    end if
    if not m.forProfile then addOption("Use profile default",{kind:"qualityDefault"},m.deviceQuality = invalid)
    for each option in m.stream.qualities
        levels = ["low","medium","high"]
        if option.res = "original" then levels = ["high"]
        for each level in levels
            value = {res:option.res,level:level}
            active = m.stream.quality.res = option.res and (option.res = "original" or m.stream.quality.level = level)
            addOption(qualityLabel(value),{kind:"qualitySet",value:value},active)
        end for
    end for
    showPlaybackMenu(cursor)
end sub

sub qualityChoice(action as object)
    if action.kind = "quality"
        m.forProfile = false
        videoQualities(1)
    else if action.kind = "qualityScope"
        m.forProfile = not m.forProfile
        videoQualities(1)
    else if action.kind = "qualityDefault"
        if m.deviceQuality = invalid
            closeOptions()
            return
        end if
        m.deviceQuality = invalid
        rememberDevice()
        restartAt(snapshot().time,{},true)
    else
        m.deviceQuality = action.value
        if m.forProfile
            m.deviceQuality = invalid
            rememberVideoChoice({quality:action.value})
        end if
        rememberDevice()
        restartAt(snapshot().time,{quality:action.value})
    end if
end sub

function offsetLabel(ms as integer) as string
    text = ms.toStr() + " ms"
    if ms > 0 then text = "+" + text
    return "    ‹   " + text + "   ›"
end function

sub timingMenu(cursor as integer)
    beginPlaybackMenu("Audio and subtitle sync")
    addOption("Audio on this TV"+offsetLabel(m.timing[0]),{kind:"timingAdjust"})
    addOption("Subtitles for this title"+offsetLabel(m.timing[1]),{kind:"timingAdjust"})
    addOption("Apply changes",{kind:"timingApply"})
    addOption("Reset both to zero",{kind:"timingReset"})
    m.top.findNode("syncHint").visible = true
    showPlaybackMenu(cursor)
end sub

function adjustTiming(key as string) as boolean
    row = m.options.itemFocused
    if row <> 1 and row <> 2 then return false
    delta = 0
    if key = "right" then delta = 100
    if key = "left" then delta = -100
    if key = "fastforward" then delta = 1000
    if key = "rewind" then delta = -1000
    if delta = 0 then return false
    value = m.timing[row-1] + delta
    if value < -10000 then value = -10000
    if value > 10000 then value = 10000
    m.timing[row-1] = value
    timingMenu(row)
    return true
end function

sub timingChoice(action as object)
    if action.kind = "timing"
        m.timing = [cint(m.audioDelay*1000),cint(m.subDelay*1000)]
        timingMenu(1)
    else if action.kind = "timingReset"
        m.timing = [0,0]
        timingMenu(3)
    else if action.kind = "timingAdjust"
        timingMenu(3)
    else
        audio = m.timing[0]/1000.0
        subs = m.timing[1]/1000.0
        if audio = m.audioDelay and subs = m.subDelay
            m.top.findNode("syncHint").visible = false
            closeOptions()
            return
        end if
        m.audioDelay = audio
        m.subDelay = subs
        rememberDevice()
        restartAt(snapshot().time,{})
    end if
end sub
